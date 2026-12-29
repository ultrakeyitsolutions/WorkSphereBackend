/**
 * Switches for the permission corrections (see docs/ACCESS_CONTROL_BASELINE.md).
 *
 * This is NOT another permission system: it never decides who may do what. The
 * existing checks make the decision; a rule only says whether a NEW, stricter
 * check is ignored, observed or applied.
 *
 *   off      the new check has no effect (default)
 *   shadow   the request continues; a would-be refusal is logged
 *   enforce  the new check decides
 *
 * Configured per rule with ACCESS_RULES_SHADOW and ACCESS_RULES_ENFORCED
 * (comma-separated names). Read once at startup, so a change needs a restart.
 *
 * PR 10: the rules in COMPANY_SCOPED_RULES can also be set per organization with
 * ACCESS_RULES_COMPANY_MODES, so one pilot company can be enforced (or kept off) while the
 * others follow the global mode. Their call sites always know the company.
 */
import { env } from '../../config/env';
import { logger } from '../../config/logger';

export type RuleMode = 'off' | 'shadow' | 'enforce';

/**
 * Every rule that can be switched. Each is connected where its service lives
 * (docs/ACCESS_CONTROL_BASELINE.md lists them); they are independent of one another.
 */
export const ACCESS_RULES = [
    'company-role',
    'admin-endpoints',
    'project-write',
    'task-write',
    'manager-identity',
    // PR 7: per-member permissions (quick meetings, permission editing) and the manager
    // permissions activated in PR 7 (leave and correction reviews, calendar, meetings, projects).
    'member-permissions',
    'manager-permissions',
    // PR 8: the centralized access engine (access-control.service.ts). Off: the existing
    // middleware decide, as before. Shadow: they still decide; the engine's decision is compared
    // and differences are logged. Enforce: the engine decides for the migrated middleware.
    // It never changes the mode of the seven rules above.
    'access-engine',
    // PR 9: where individual permission overrides are read from. Off: the account (User), as
    // before. Shadow: still the account; the company-specific answer is compared and differences
    // are logged in both directions. Enforce: the membership in the session's company
    // (membership-permissions.service.ts). Independent of the eight rules above.
    'company-member-permissions',
    // PR 10: how plan features are matched and subscriptions validated (entitlement.service.ts).
    // Off: the existing partial-text matching and checks. Shadow: still those; the exact-key
    // answer is compared and differences are logged in both directions. Enforce: exact keys and
    // approved aliases only, one subscription validity policy, and company settings that cannot
    // be read never open a feature. Independent of the nine rules above.
    'entitlement-resolution',
    // ORG 5: published organization permission policies (department, team, position) and their
    // inheritance (organization/permissions/org-permission-engine.ts). Off: not read. Shadow:
    // computed, differences logged, answers unchanged. Enforce: applied to the integrated
    // permissions. Only for companies with the organization foundation on. Independent of the
    // rules above: it never switches project-write, task-write or any other rule on.
    'organization-permissions',
    // ORG 8: temporary delegation (organization/delegations). Off: delegation endpoints answer 404 and
    // the access engine never reads delegations. Shadow: delegations can be prepared and scheduled;
    // delegated grants are computed and differences logged, nothing is granted and no notification
    // is sent. Enforce: active delegations add delegated paths to the organization layer (they take
    // effect only where organization-permissions is enforced too). Independent of the rules above.
    'organization-delegation',
    // ORG 9: approval workflows (organization/approvals). Off: no workflow is read, existing direct
    // operations behave exactly as before and request endpoints answer 404. Shadow: workflows can be
    // configured and previewed; direct operations that a workflow would gate are logged only; no
    // request executes and no notification is sent. Enforce: applicable workflows gate the direct
    // operations and approved requests execute through the existing services.
    'organization-approvals',
] as const;
export type AccessRule = (typeof ACCESS_RULES)[number];

/** Rules whose every call site passes the company, so a mode per organization is meaningful. */
export const COMPANY_SCOPED_RULES: readonly AccessRule[] = ['company-member-permissions', 'entitlement-resolution', 'organization-permissions', 'organization-delegation', 'organization-approvals'];

/**
 * What may be logged about a decision. IDs and short machine codes only:
 * never names, emails, tokens or request bodies.
 */
export interface RuleContext {
    reason?: string;
    userId?: unknown;
    companyId?: unknown;
    resourceType?: string;
    resourceId?: unknown;
}

const splitNames = (list: string | undefined): string[] =>
    (list || '').split(',').map((name) => name.trim().toLowerCase()).filter(Boolean);

/**
 * Turns the two lists into a mode per rule. A rule in both lists is in shadow:
 * a half-finished edit must never block users. Unknown names are returned, not
 * applied, so a typo cannot switch anything on.
 */
export function parseRuleModes(
    enforced: string | undefined,
    shadow: string | undefined
): { modes: Record<AccessRule, RuleMode>; unknown: string[] } {
    const enforcedNames = new Set(splitNames(enforced));
    const shadowNames = new Set(splitNames(shadow));
    const modes = {} as Record<AccessRule, RuleMode>;
    for (const rule of ACCESS_RULES) {
        modes[rule] = shadowNames.has(rule) ? 'shadow' : enforcedNames.has(rule) ? 'enforce' : 'off';
    }
    const known = new Set<string>(ACCESS_RULES);
    const unknown = [...new Set([...enforcedNames, ...shadowNames])].filter((name) => !known.has(name));
    return { modes, unknown };
}

const { modes, unknown } = parseRuleModes(env.ACCESS_RULES_ENFORCED, env.ACCESS_RULES_SHADOW);
if (unknown.length > 0) {
    logger.warn({ unknownRuleCount: unknown.length, knownRules: ACCESS_RULES }, '[AccessRules] Unknown rule names ignored');
}

const OBJECT_ID_TEXT = /^[a-f0-9]{24}$/i;
const MODES: readonly RuleMode[] = ['off', 'shadow', 'enforce'];

/**
 * Parses ACCESS_RULES_COMPANY_MODES: `rule:mode:id|id;rule:mode:id`. Only company-scoped rules,
 * known modes and valid ids are kept; anything else is counted and ignored (a typo never switches
 * anything on). The same company listed twice for one rule keeps the more cautious mode
 * (shadow over enforce over off).
 */
export function parseCompanyRuleModes(text: string | undefined): {
    modes: Partial<Record<AccessRule, Map<string, RuleMode>>>;
    ignored: number;
} {
    const out: Partial<Record<AccessRule, Map<string, RuleMode>>> = {};
    let ignored = 0;
    const caution = (m: RuleMode) => (m === 'shadow' ? 2 : m === 'enforce' ? 1 : 0);
    for (const entry of (text || '').split(';').map((e) => e.trim()).filter(Boolean)) {
        const [ruleName, modeName, ids] = entry.split(':').map((part) => (part || '').trim());
        const rule = (ruleName || '').toLowerCase() as AccessRule;
        const mode = (modeName || '').toLowerCase() as RuleMode;
        if (!COMPANY_SCOPED_RULES.includes(rule) || !MODES.includes(mode)) { ignored++; continue; }
        const map = (out[rule] ||= new Map<string, RuleMode>());
        for (const id of (ids || '').split('|').map((i) => i.trim()).filter(Boolean)) {
            if (!OBJECT_ID_TEXT.test(id)) { ignored++; continue; }
            const key = id.toLowerCase();
            const existing = map.get(key);
            map.set(key, existing && caution(existing) > caution(mode) ? existing : mode);
        }
    }
    return { modes: out, ignored };
}

const companyModes = parseCompanyRuleModes(env.ACCESS_RULES_COMPANY_MODES);
if (companyModes.ignored > 0) {
    logger.warn({ ignoredCount: companyModes.ignored, companyScopedRules: COMPANY_SCOPED_RULES }, '[AccessRules] Invalid per-organization rule entries ignored');
}

/** Rules that are enforced for some companies when nothing is configured for them. */
const enforcedByDefault = new Map<AccessRule, (companyId: unknown) => boolean>();
export function enforceForCompanies(rules: readonly AccessRule[], applies: (companyId: unknown) => boolean): void {
    for (const rule of rules) enforcedByDefault.set(rule, applies);
}

/**
 * The mode of a rule; for a company-scoped rule and a company listed in
 * ACCESS_RULES_COMPANY_MODES, that company's mode instead of the global one.
 */
export const getRuleMode = (rule: AccessRule, companyId?: unknown): RuleMode => {
    if (companyId !== undefined && companyId !== null) {
        const perCompany = companyModes.modes[rule]?.get(String(companyId).toLowerCase());
        if (perCompany) return perCompany;
        if ((modes[rule] ?? 'off') === 'off' && enforcedByDefault.get(rule)?.(companyId)) return 'enforce';
    }
    return modes[rule] ?? 'off';
};

/** Logs only values that look like an id or a machine code, whatever the caller passes. */
const OBJECT_ID = /^[a-f0-9]{24}$/i;
const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
const safeId = (value: unknown): string | undefined => {
    if (value === undefined || value === null) return undefined;
    const text = String(value);
    return OBJECT_ID.test(text) ? text : '[not-an-id]';
};
const safeCode = (value: string | undefined): string | undefined =>
    value === undefined ? undefined : CODE.test(value) ? value : '[invalid]';

/**
 * Applies a rule to the result of a new check.
 *
 * @param allowed what the new check decided
 * @returns whether the request may continue as far as THIS rule is concerned.
 *          Existing checks still apply: a `true` here never grants anything.
 */
export function applyRule(rule: AccessRule, allowed: boolean, context: RuleContext = {}): boolean {
    const mode = getRuleMode(rule, context.companyId);
    if (mode === 'off' || allowed) return true;

    logger.warn(
        {
            accessRule: rule,
            mode,
            reason: safeCode(context.reason),
            userId: safeId(context.userId),
            companyId: safeId(context.companyId),
            resourceType: safeCode(context.resourceType),
            resourceId: safeId(context.resourceId),
        },
        mode === 'enforce' ? '[AccessRules] Refused' : '[AccessRules] Would be refused'
    );
    return mode !== 'enforce';
}

/**
 * Records, in shadow mode only, a difference that is not a refusal: the new check would
 * show less (a narrower list) or allow something today's check refuses. Off and enforce
 * log nothing here: off changes nothing, and enforce applies the new result itself.
 */
export function noteRuleDifference(rule: AccessRule, context: RuleContext = {}): void {
    if (getRuleMode(rule, context.companyId) !== 'shadow') return;
    logger.warn(
        {
            accessRule: rule,
            mode: 'shadow',
            reason: safeCode(context.reason),
            userId: safeId(context.userId),
            companyId: safeId(context.companyId),
            resourceType: safeCode(context.resourceType),
            resourceId: safeId(context.resourceId),
        },
        '[AccessRules] Would differ'
    );
}

/**
 * Tests only: switches one rule's mode inside a running process, so one test can send the same
 * request with a rule off, in shadow and enforced and compare the answers (PR 8 parity tests).
 * Refused outside a test run: production modes come only from the environment, at startup.
 * @returns the previous mode
 */
export function setRuleModeForTests(rule: AccessRule, mode: RuleMode): RuleMode {
    if (process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
        throw new Error('setRuleModeForTests is only available in tests');
    }
    const previous = modes[rule];
    modes[rule] = mode;
    return previous;
}

/**
 * Tests only: sets (or with `null` removes) one organization's mode for a company-scoped rule.
 * @returns the previous per-organization mode, or null
 */
export function setCompanyRuleModeForTests(rule: AccessRule, companyId: string, mode: RuleMode | null): RuleMode | null {
    if (process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
        throw new Error('setCompanyRuleModeForTests is only available in tests');
    }
    if (!COMPANY_SCOPED_RULES.includes(rule)) throw new Error(`${rule} cannot be set per organization`);
    const map = (companyModes.modes[rule] ||= new Map<string, RuleMode>());
    const key = String(companyId).toLowerCase();
    const previous = map.get(key) ?? null;
    if (mode === null) map.delete(key);
    else map.set(key, mode);
    return previous;
}
