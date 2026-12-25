-- 221: Reset going_concern flags set by the old "any substantial doubt hit" rule.
--
-- Before this change, company_financials.going_concern was true whenever SEC full-text
-- search found "substantial doubt" anywhere in the latest 10-K / 10-Q / 20-F, so
-- risk-factor boilerplate ("could raise substantial doubt"), ASC 205-40 methodology
-- text and "the doubt has been alleviated" all counted. On 2026-12-24: 318 latest
-- rows true, 52 of them with runway above 24 months (Hutchmed, Legend, Dianthus,
-- Veradermics, Praxis, Nurix ...); 566 rows true across all periods.
--
-- The ingest now reads the filing and keeps the flag only for the auditor's
-- going-concern paragraph or management's conclusion, and vetoes it when runway is
-- above 36 months (lib/ingestion/going-concern.ts). This migration brings stored rows
-- in line until the company-financials cron revisits each company.
--
-- APPLY AFTER the code is deployed: the cron running the old code re-stamps the flag.
-- Not applied. Read-only measurement behind the CIK list: every latest-true company's
-- latest periodic filing fetched from SEC and classified on 2026-12-24 (243 CIKs:
-- 187 conclusive, 56 not).

BEGIN;

-- 1. A runway above three years contradicts a going-concern conclusion (any period).
UPDATE public.company_financials
   SET going_concern = false
 WHERE going_concern IS TRUE
   AND runway_months > 36;

-- 2. Latest row of companies whose latest filing has no going-concern finding
--    (only hypothetical risk factors, methodology text, or alleviated doubt).
WITH latest AS (
  SELECT DISTINCT ON (company_id) company_id, fiscal_period_end
    FROM public.company_financials
   ORDER BY company_id, fiscal_period_end DESC
)
UPDATE public.company_financials f
   SET going_concern = false
  FROM latest l
 WHERE f.company_id = l.company_id
   AND f.fiscal_period_end = l.fiscal_period_end
   AND f.going_concern IS TRUE
   AND f.cik IN (
  '1107421', '1326205', '1348362', '1390478', '1408443', '1472091', '1479615', '1501697', '1514183',
  '1534525', '1536196', '1549595', '1557746', '1626971', '1641631', '1645469', '1648257', '1661998',
  '1668243', '1681087', '1689548', '1690585', '1699382', '1701108', '1725160', '1730463', '1737953',
  '1759138', '1766140', '1771885', '1798749', '1800315', '1801198', '1827635', '1833769', '1840748',
  '1845337', '1878313', '1919246', '1935979', '1956827', '1971387', '1980845', '2002988', '2022626',
  '2035832', '2042347', '2056611', '2131524', '318306', '72444', '818033', '845982', '882291',
  '887151', '888721'
   );

-- 3. Older periods: the flag was stamped from the then-latest filing under the old
--    rule and cannot be re-checked cheaply. Treat it as unknown, not true.
WITH latest AS (
  SELECT DISTINCT ON (company_id) company_id, fiscal_period_end
    FROM public.company_financials
   ORDER BY company_id, fiscal_period_end DESC
)
UPDATE public.company_financials f
   SET going_concern = NULL
  FROM latest l
 WHERE f.company_id = l.company_id
   AND f.fiscal_period_end < l.fiscal_period_end
   AND f.going_concern IS TRUE;

COMMIT;
