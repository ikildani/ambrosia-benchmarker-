import {
  classifyGoingConcernSentence,
  classifyGoingConcernText,
  corroborateGoingConcern,
  filingHtmlToText,
} from '@/lib/ingestion/going-concern';
import { keepIntentSignal } from '@/lib/ingestion/management-intent';
import { intentSignalQualifies } from '@/lib/radar/backtest/features';
import {
  companyNamePatterns,
  headlineNamesCompany,
  isCompanySubject,
  isRoundupHeadline,
  keywordsAboutCompany,
} from '@/lib/radar/press-subject';
import { STRATEGIC_REVIEW_KEYWORDS } from '@/lib/radar/signal-detection';

describe('going-concern sentence classifier', () => {
  it.each([
    ["These conditions raise substantial doubt about the Company's ability to continue as a going concern within one year after the date that these financial statements are issued.", 'conclusive'],
    ['substantial doubt exists as to our ability to continue as a going concern', 'conclusive'],
    ['Management has concluded that there is substantial doubt about our ability to continue as a going concern', 'conclusive'],
    ["The Company has suffered recurring losses from operations that raise substantial doubt about its ability to continue as a going concern.", 'conclusive'],
    ["If we are unable to raise additional capital, there could be substantial doubt about our ability to continue as a going concern.", 'hypothetical'],
    ['Our failure to obtain financing may raise substantial doubt about our ability to continue as a going concern.', 'hypothetical'],
    ["the Company concluded that substantial doubt about its ability to continue as a going concern has been alleviated", 'alleviated'],
    ["Management's plans alleviate the substantial doubt about the Company's ability to continue as a going concern.", 'alleviated'],
    ['substantial doubt about our ability to continue as a going concern', 'unclear'],
    ['The accompanying financial statements have been prepared assuming the Company will continue as a going concern.', 'none'],
    ['Additional funding will be required in the future.', 'none'],
  ])('%s → %s', (sentence, expected) => {
    expect(classifyGoingConcernSentence(sentence)).toBe(expected);
  });

  it('a filing with only risk-factor boilerplate is not a going concern', () => {
    const html = `<p>Risk Factors.</p><p>If we fail to raise capital, this could raise substantial doubt about our ability to continue as a going concern.</p>
      <p>We believe our cash will fund operations for at least the next 24 months.</p>`;
    expect(classifyGoingConcernText(filingHtmlToText(html)).classification).toBe('hypothetical');
  });

  it('an auditor going-concern paragraph wins over boilerplate', () => {
    const text = 'Such a failure could raise substantial doubt about our ability to continue. The Company has recurring losses that raise substantial doubt about its ability to continue as a going concern.';
    const r = classifyGoingConcernText(text);
    expect(r.classification).toBe('conclusive');
    expect(r.counts.hypothetical).toBe(1);
  });

  it('"plans do not alleviate" is conclusive even next to an alleviation word', () => {
    const text = 'These conditions raise substantial doubt about our ability to continue as a going concern. Management has concluded that its plans do not alleviate the substantial doubt about our ability to continue as a going concern.';
    expect(classifyGoingConcernText(text).classification).toBe('conclusive');
  });

  it('auditor responsibility boilerplate ("conclude whether ... raise substantial doubt") is not a finding', () => {
    expect(classifyGoingConcernSentence("Conclude whether, in our judgment, there are conditions or events, considered in the aggregate, that raise substantial doubt about the Group's ability to continue as a going concern for a reasonable period of time.")).toBe('hypothetical');
    expect(classifyGoingConcernSentence('there is substantial doubt as to the enforceability in France of judgments of U.S. courts')).toBe('none');
  });

  it('alleviated wins over a conclusive sentence in the same filing', () => {
    const text = 'These conditions raise substantial doubt about our ability to continue as a going concern. Management believes its plans alleviate the substantial doubt about our ability to continue as a going concern.';
    expect(classifyGoingConcernText(text).classification).toBe('alleviated');
  });

  it('a long runway vetoes the flag; unknown runway leaves it', () => {
    expect(corroborateGoingConcern(true, 40)).toBe(false);
    expect(corroborateGoingConcern(true, 36)).toBe(true);
    expect(corroborateGoingConcern(true, null)).toBe(true);
    expect(corroborateGoingConcern(null, 40)).toBeNull();
    expect(corroborateGoingConcern(false, 3)).toBe(false);
  });
});

describe('going-concern intent signals', () => {
  const sig = (quote: string) => ({ signal_type: 'going_concern_language', quote });
  it('keeps only findings at write time', () => {
    expect(keepIntentSignal(sig('These matters raise substantial doubt about the Company\'s ability to continue as a going concern.'))).toBe(true);
    expect(keepIntentSignal(sig('Additional funding will be required in the future to continue with the Company\'s planned research.'))).toBe(false);
    expect(keepIntentSignal(sig('substantial doubt about its ability to continue as a going concern has been alleviated'))).toBe(false);
    expect(keepIntentSignal({ signal_type: 'layoffs', quote: 'anything' })).toBe(true);
  });
  it('scores a finding only when the runway does not contradict it', () => {
    const q = sig('there is substantial doubt about the Company\'s ability to continue as a going concern');
    expect(intentSignalQualifies(q, 8)).toBe(true);
    expect(intentSignalQualifies(q, null)).toBe(true);
    expect(intentSignalQualifies(q, 40)).toBe(false);
    // A bare fragment needs a known short runway.
    expect(intentSignalQualifies(sig('substantial doubt about our ability to continue as a going concern'), 6)).toBe(true);
    expect(intentSignalQualifies(sig('substantial doubt about our ability to continue as a going concern'), null)).toBe(false);
    expect(intentSignalQualifies(sig('our ability to continue as a going concern and our need for additional funding'), 5)).toBe(false);
  });
});

describe('press subject test (strategic_review)', () => {
  const roundup = {
    headline: 'This week in charts: China deals, stock flatlines and Lilly\u2019s M&A spree',
    body_text: 'Hutchmed and Simcere signed deals. Alumis completed its restructuring of the TYK2 program. Lilly kept buying.',
    source: 'news',
  };

  it('name patterns', () => {
    expect(companyNamePatterns('Hutchmed')).toEqual(['hutchmed']);
    expect(companyNamePatterns('Eli Lilly and Company Limited (UK) (ref: H7T-BP-0003)')).toContain('lilly');
    expect(companyNamePatterns('Cell Therapy Limited')).toEqual([]);
    expect(companyNamePatterns('Alexion/AstraZeneca')).toEqual(expect.arrayContaining(['alexion', 'astrazeneca']));
  });

  it('a weekly roundup is never a subject', () => {
    expect(isRoundupHeadline(roundup.headline)).toBe(true);
    expect(isCompanySubject(roundup, 'Hutchmed')).toBe(false);
    expect(isCompanySubject(roundup, 'Alumis')).toBe(false);
    expect(keywordsAboutCompany(roundup, 'Hutchmed', STRATEGIC_REVIEW_KEYWORDS)).toEqual([]);
  });

  it('a news article about one company does not lend its keywords to companies named in passing', () => {
    const pr = {
      headline: 'Bolt makes inflammation play with Prana reverse merger, $120M financing',
      body_text: 'Bolt Biotherapeutics will combine with Prana Therapies in a reverse merger. Bolt previously partnered with Genentech.',
      source: 'news',
    };
    expect(keywordsAboutCompany(pr, 'Bolt Biotherapeutics, Inc.', STRATEGIC_REVIEW_KEYWORDS)).toEqual(['reverse merger']);
    expect(keywordsAboutCompany(pr, 'Genentech', STRATEGIC_REVIEW_KEYWORDS)).toEqual([]);
  });

  it('a company-issued release counts "the Company" sentences', () => {
    const pr = {
      headline: 'Curis Announces Review of Strategic Alternatives to Maximize Stockholder Value',
      body_text: 'LEXINGTON, Mass. -- Curis, Inc. today announced that its board has formed a special committee. The Company has engaged an advisor.',
      source: 'prnewswire',
    };
    expect(keywordsAboutCompany(pr, 'Curis, Inc.', STRATEGIC_REVIEW_KEYWORDS)).toEqual(expect.arrayContaining(['strategic alternative', 'special committee']));
  });

  it('headline check for press categories', () => {
    expect(headlineNamesCompany('Cadrenal launches strategic review for late-stage cardiology pipeline', 'Cadrenal Therapeutics')).toBe(true);
    expect(headlineNamesCompany(roundup.headline, 'Eli Lilly')).toBe(false);
  });
});
