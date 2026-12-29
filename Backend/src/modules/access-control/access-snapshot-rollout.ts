/**
 * Rollout of the unified access snapshot (PR 11N). Independent of the ten correction rules in
 * access-rules.ts: it never changes their modes, and they never change it.
 *
 *   off      GET /module-access/me answers exactly as before (no `access` object, no extra query)
 *   shadow   the snapshot is added and compared with the existing decisions; differences are
 *            logged (codes and ids only). Screens keep using the existing data sources.
 *   enforce  the snapshot is added; migrated screens use it (`access.rollout.mode`).
 *
 * The snapshot only describes decisions. Every endpoint keeps its own authorization in every mode.
 *
 * Configured with ACCESS_SNAPSHOT_MODE (off | shadow | enforce). Anything else is `off`, with a
 * warning: a typo never switches anything on. Read once at startup.
 */
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import type { RuleMode } from './access-rules';

const MODES: readonly RuleMode[] = ['off', 'shadow', 'enforce'];

export function parseSnapshotMode(text: string | undefined): { mode: RuleMode; invalid: boolean } {
    const value = (text || '').trim().toLowerCase();
    if (!value) return { mode: 'off', invalid: false };
    return MODES.includes(value as RuleMode) ? { mode: value as RuleMode, invalid: false } : { mode: 'off', invalid: true };
}

const parsed = parseSnapshotMode(env.ACCESS_SNAPSHOT_MODE);
if (parsed.invalid) {
    logger.warn({ knownModes: MODES }, '[AccessSnapshot] Unknown ACCESS_SNAPSHOT_MODE ignored; snapshot is off');
}
let mode: RuleMode = parsed.mode;

export const accessSnapshotMode = (): RuleMode => mode;

/** Tests only: switches the mode inside a running process. @returns the previous mode */
export function setAccessSnapshotModeForTests(next: RuleMode): RuleMode {
    if (process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
        throw new Error('setAccessSnapshotModeForTests is only available in tests');
    }
    const previous = mode;
    mode = next;
    return previous;
}
