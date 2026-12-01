/**
 * The committed HGNC subset (data/hgnc-target-index.json) used to normalize targets at runtime.
 * Regenerate: scripts/deal-target-backfill.ts --hgnc <hgnc_complete_set.txt> --write-index
 */
import type { HgncIndex } from '@/lib/deals/target-normalize';
import indexJson from '../../data/hgnc-target-index.json';

export const TARGET_INDEX: HgncIndex = indexJson as unknown as HgncIndex;
