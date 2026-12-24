import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { timingSafeEqual } from 'crypto';
import { runPressReleaseIngestion, runPressBacklogExtraction } from '@/lib/ingestion/press-releases';
import { logCronRun, reclassifyOtherDeals } from '@/lib/cron-utils';
import { notifyHighValueDeal } from '@/lib/slack/notify';
import { runCronIntelligence } from '@/lib/cron-intelligence';

export const maxDuration = 300; // 5 minutes max
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  // Security: Require cron secret (same pattern as deals-update)
  const authHeader = request.headers.get('authorization');
  const cronSecret = process.env.CRON_SECRET;

  if (!cronSecret) {
    console.error('CRON_SECRET environment variable is not set');
    return NextResponse.json({ error: 'Server configuration error' }, { status: 500 });
  }

  const expectedToken = `Bearer ${cronSecret}`;
  const providedToken = authHeader || '';

  const isValidLength = providedToken.length === expectedToken.length;
  const tokenToCompare = isValidLength ? providedToken : expectedToken;

  const isValid = isValidLength && timingSafeEqual(
    Buffer.from(tokenToCompare),
    Buffer.from(expectedToken)
  );

  if (!isValid) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const startTime = Date.now();
    const supabase = createServiceClient();
    const anthropicApiKey = process.env.ANTHROPIC_API_KEY;

    if (!anthropicApiKey) {
      return NextResponse.json({ error: 'ANTHROPIC_API_KEY not configured' }, { status: 500 });
    }

    // ?persist_only=true stores every feed item in press_releases without the
    // live-feed extraction pass (the stored-backlog pass below still runs, capped);
    // ?backfill=true&months=24 pages the feeds that support paging.
    // One-off catch-up (Dec 2 2026), stored rows only:
    //   ?since=2026-10-10&spend=backlog&skip_fetch=true&max_items=150
    // since= reaches back to 2026-09-01 at most (CATCH_UP_FLOOR); spend=backlog charges the press catch-up allowance
    // (lib/ai/spend-guard.ts AI_BACKLOG_PRESS_USD) instead of the live newswire slice.
    const searchParams = request.nextUrl.searchParams;
    const skipFetch = searchParams.get('skip_fetch') === 'true';
    const sinceParam = searchParams.get('since');
    const since = sinceParam && /^\d{4}-\d{2}-\d{2}$/.test(sinceParam) ? sinceParam : undefined;
    const maxItemsParam = Number(searchParams.get('max_items'));
    const maxModelCalls = Number.isFinite(maxItemsParam) && maxItemsParam > 0 ? Math.min(150, maxItemsParam) : 15;
    const result = skipFetch
      ? { sources_checked: 0, articles_found: 0, potential_deals: 0, deals_extracted: 0, deals_inserted: 0, press_releases_persisted: 0, errors: [] as string[] }
      : await runPressReleaseIngestion(supabase, anthropicApiKey, {
        maxArticlesPerSource: 15,
        timeBudgetMs: 250_000, // 250s safe margin for 300s Vercel limit
        persistOnly: searchParams.get('persist_only') === 'true',
        backfill: searchParams.get('backfill') === 'true',
        months: Number(searchParams.get('months')) || 24,
      });

    // Dec 2 2026: then work through stored, deal-flagged press releases the live pass never
    // reached (feeds scroll past them between daily extraction runs). Skipped in backfill mode.
    // Uses the time left in the 300 s function, capped at 120 s and 15 model calls (~$0.15).
    let backlog: Awaited<ReturnType<typeof runPressBacklogExtraction>> | null = null;
    if (searchParams.get('backfill') !== 'true') {
      const remaining = 270_000 - (Date.now() - startTime);
      if (remaining > 20_000) {
        backlog = await runPressBacklogExtraction(supabase, anthropicApiKey, {
          maxModelCalls,
          days: 14,
          since,
          spendSource: searchParams.get('spend') === 'backlog' ? 'press-backlog' : 'press-releases',
          // A catch-up run may use the whole function; scheduled runs keep the 120 s cap.
          timeBudgetMs: Math.min(since ? 250_000 : 120_000, remaining - 15_000),
        });
        result.deals_extracted += backlog.extracted;
        result.deals_inserted += backlog.inserted;
        result.errors.push(...backlog.errors);
        await supabase.from('data_ingestion_log').insert({
          source: 'press_releases_backlog',
          run_type: since ? 'catch_up' : 'scheduled',
          parameters: { stopped: backlog.stopped, since: since ?? null, max_model_calls: maxModelCalls, spend: searchParams.get('spend') === 'backlog' ? 'press-backlog' : 'press-releases', funnel: backlog.funnel },
          records_fetched: backlog.candidates,
          records_processed: backlog.judged,
          records_inserted: backlog.inserted,
          records_failed: backlog.errors.length,
          errors: backlog.errors.slice(0, 50),
          status: backlog.errors.length > 0 ? 'partial' : 'completed',
          completed_at: new Date().toISOString(),
        });
      }
    }

    const durationMs = Date.now() - startTime;

    // Post-processing: reclassify 'other' deals and log
    if (result.deals_inserted > 0) {
      await reclassifyOtherDeals(supabase);

      // Alert on high-value deals ($500M+)
      const { data: newBigDeals } = await supabase
        .from('deals')
        .select('licensee_name, licensor_name, asset_name, total_deal_value_usd, deal_type, therapeutic_area, announced_date')
        .gte('created_at', new Date(startTime).toISOString())
        .gte('total_deal_value_usd', 500000000)
        .order('total_deal_value_usd', { ascending: false });

      if (newBigDeals && newBigDeals.length > 0) {
        for (const deal of newBigDeals) {
          await notifyHighValueDeal({
            licensee: deal.licensee_name,
            licensor: deal.licensor_name,
            asset: deal.asset_name || 'Undisclosed',
            totalValue: deal.total_deal_value_usd,
            dealType: deal.deal_type,
            therapeuticArea: deal.therapeutic_area,
            announcedDate: deal.announced_date,
          }).catch(err => console.error('[Press Releases] Slack alert error:', err));
        }
      }
    }

    // The library logs the run as 'press_releases' with its funnel; a second
    // 'press_releases_cron' row for the same run double-counted every day.


    // Diagnostic log: if we processed many items but inserted none, log skip reasons
    if (result.deals_inserted === 0 && result.potential_deals > 10) {
      const skipBreakdown = {
        totalArticlesFound: result.articles_found,
        potentialDeals: result.potential_deals,
        dealsExtracted: result.deals_extracted,
        dealsInserted: result.deals_inserted,
        errorCount: result.errors.length,
        topErrors: result.errors.slice(0, 5),
        likelyCause: result.deals_extracted === 0
          ? 'extraction_failure: Claude failed to extract deals from articles'
          : result.deals_extracted > 0 && result.deals_inserted === 0
            ? 'dedup_or_validation: deals extracted but rejected by validation or duplicate check'
            : 'unknown',
      };
      console.log(
        `[press-releases] Processed ${result.potential_deals} but inserted 0. Breakdown:`,
        JSON.stringify(skipBreakdown, null, 2)
      );
    }

    // Run cron intelligence
    const healthReport = await runCronIntelligence(supabase, 'press_releases_cron', {
      processed: result.potential_deals,
      inserted: result.deals_inserted,
      skipped: result.potential_deals - result.deals_inserted - result.errors.length,
      errors: result.errors.length,
    });

    return NextResponse.json({
      success: true,
      durationMs,
      sources_checked: result.sources_checked,
      articles_found: result.articles_found,
      potential_deals: result.potential_deals,
      deals_extracted: result.deals_extracted,
      deals_inserted: result.deals_inserted,
      backlog: backlog && { candidates: backlog.candidates, judged: backlog.judged, inserted: backlog.inserted, stopped: backlog.stopped },
      errors: result.errors.length,
      error_details: result.errors.slice(0, 10),
      health: healthReport.status,
      recommendation: healthReport.recommendation,
    });
  } catch (error) {
    console.error('Daily press release ingestion error:', error);
    return NextResponse.json(
      { error: 'Press release ingestion failed', details: String(error) },
      { status: 500 }
    );
  }
}
