/**
 * Rollout of the centralized access engine (PR 8K), rule `access-engine`.
 *
 *   off      the existing check decides; the engine is not called (no extra work)
 *   shadow   the existing check decides; the engine decides as well and any difference is
 *            logged, in both directions (allowed before / refused now, refused before / allowed
 *            now). The response never changes.
 *   enforce  the engine decides; the existing check is not called
 *
 * Only decisions are compared: no business operation runs here, so nothing runs twice. Logged:
 * the rule, the check, a reason code and record ids (access-rules.ts filters them), never names,
 * emails, tokens or request bodies.
 *
 * This rule is independent of the seven others: the engine answers each of them in the mode it
 * is in (access-control.service.ts), so turning the engine on cannot turn another rule on.
 */
import type { Response } from 'express';
import { logger } from '../../config/logger';
import { sendError } from '../../utils/response';
import { noteRuleDifference, getRuleMode, RuleMode } from './access-rules';
import { ACCESS_ENGINE_RULE } from './access-context';
import type { AccessDecision } from './access.types';

export interface ParityRecord {
    check: string;
    direction: 'LEGACY_ALLOWED_ENGINE_REFUSED' | 'LEGACY_REFUSED_ENGINE_ALLOWED' | 'STATUS_DIFFERS';
    legacyReason: string;
    engineReason: string;
}

const MAX_RECORDS = 500;
const parity = { compared: 0, differences: [] as ParityRecord[], engineErrors: 0 };

/** Shadow comparison counters (tests and diagnostics). */
export const AccessEngineParity = {
    snapshot: () => ({ compared: parity.compared, differences: [...parity.differences], engineErrors: parity.engineErrors }),
    reset: () => {
        parity.compared = 0;
        parity.differences = [];
        parity.engineErrors = 0;
    },
};

export const engineMode = (): RuleMode => getRuleMode(ACCESS_ENGINE_RULE);

interface Subject {
    userId?: unknown;
    companyId?: unknown;
}

/**
 * Decides one check through the rule.
 * @param check   short name of the check (`authorizePermissions`, `requireModuleAccess`…)
 * @param legacy  the existing decision
 * @param engine  the engine's decision; receives `observeOnly` true in shadow, so it does not
 *                log what the existing check already logs
 */
export async function decideThroughEngine(
    check: string,
    subject: Subject | undefined,
    legacy: () => Promise<AccessDecision> | AccessDecision,
    engine: (observeOnly: boolean) => Promise<AccessDecision> | AccessDecision
): Promise<AccessDecision> {
    const mode = engineMode();
    if (mode === 'off') return legacy();
    if (mode === 'enforce') return engine(false);

    const before = await legacy();
    try {
        const now = await engine(true);
        parity.compared++;
        const statusDiffers = !before.allowed && !now.allowed && (before.http?.status ?? 403) !== (now.http?.status ?? 403);
        if (before.allowed !== now.allowed || statusDiffers) {
            const direction: ParityRecord['direction'] = statusDiffers ? 'STATUS_DIFFERS'
                : before.allowed ? 'LEGACY_ALLOWED_ENGINE_REFUSED' : 'LEGACY_REFUSED_ENGINE_ALLOWED';
            if (parity.differences.length < MAX_RECORDS) {
                parity.differences.push({ check, direction, legacyReason: before.reason, engineReason: now.reason });
            }
            noteRuleDifference(ACCESS_ENGINE_RULE, {
                reason: `${direction === 'LEGACY_ALLOWED_ENGINE_REFUSED' ? 'ENGINE_WOULD_REFUSE' : direction === 'LEGACY_REFUSED_ENGINE_ALLOWED' ? 'ENGINE_WOULD_ALLOW' : 'ENGINE_STATUS_DIFFERS'}.${now.reason}`.slice(0, 64),
                userId: subject?.userId,
                companyId: subject?.companyId,
                resourceType: check,
            });
        }
    } catch (error: any) {
        // The engine failing must never change a response in shadow.
        parity.engineErrors++;
        logger.warn({ accessRule: ACCESS_ENGINE_RULE, mode, check, errorName: error?.name }, '[AccessRules] Engine decision failed; request not affected');
    }
    return before;
}

/**
 * Sends a refusal exactly as the existing middleware did: `sendError(message, status, errors)`,
 * or the raw body for middleware that wrote one (requireCompanyFeature).
 */
export function respondRefusal(res: Response, decision: AccessDecision): Response {
    const http = decision.http ?? { status: 403, message: 'Forbidden' };
    if (http.body) return res.status(http.status).json(http.body);
    return sendError(res, http.message, http.status, http.errors);
}
