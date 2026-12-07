import { JOURNAL_LIMITS, type JournalLimits } from '@mockora/shared';

const MIN_JOURNAL_BYTES = 1024 * 1024;

/**
 * CV-7 / RB-4: the per-environment journal caps. MOCKORA_JOURNAL_MAX_BYTES
 * (min 1 MiB) replaces the 64 MB default. The live journal and the file
 * backup both read this, so the on-disk copy follows the same cap as memory.
 */
export function journalLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): JournalLimits {
  const configured = Number(env.MOCKORA_JOURNAL_MAX_BYTES);
  return configured > 0
    ? { ...JOURNAL_LIMITS, maxBytes: Math.max(MIN_JOURNAL_BYTES, configured) }
    : { ...JOURNAL_LIMITS };
}
