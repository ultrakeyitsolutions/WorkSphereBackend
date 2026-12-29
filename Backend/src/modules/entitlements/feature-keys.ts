/**
 * Feature keys (PR 10D): deterministic resolution of a requested plan-feature key.
 *
 * Before PR 10, EntitlementService.getFeatureKeyFilter widened a key by partial text: any key
 * containing "USER" also matched USERS / MAX_USERS, any key containing "TASK" also matched TASKS,
 * any key containing "REVIEW" matched USER_REVIEW_LINKS, and so on. Because the lookup then took
 * the first matching Feature, a key absent from the plan could be answered by an unrelated one
 * (Starter: TASK_TEMPLATES, RECURRING_TASKS and TASK_WORKFLOWS were allowed through TASKS;
 * USER_REVIEW_LINKS, which is in no catalogue, through USERS).
 *
 * Exact resolution, used when rule entitlement-resolution is enforced:
 *   1. the key itself, compared in canonical form (upper case, spaces and hyphens as "_");
 *   2. an approved legacy alias listed below (synonyms the old filter knew);
 *   3. otherwise UNRESOLVED: no plan feature, never a guess.
 * Pure: no database, no imports of models.
 */

/** Every key in the system catalogue (src/database/seeds/seed-features.ts), plus keys code asks for. */
export const KNOWN_FEATURE_KEYS = [
    'USERS', 'PROJECTS', 'TASKS', 'STORAGE', 'QUICK_MEETINGS',
    'TASK_MANAGEMENT', 'TASK_TEMPLATES', 'RECURRING_TASKS', 'FILE_ATTACHMENTS', 'TIME_TRACKING',
    'BASIC_ANALYTICS', 'ADVANCED_TIME_TRACKING', 'DASHBOARD_ANALYTICS', 'ROLES_PERMISSIONS', 'TASK_WORKFLOWS',
    'CHAT', 'GOOGLE_MEET', 'MS_TEAMS', 'CUSTOM_COMPANY_EMAIL', 'CUSTOM_COMPANY_THEME', 'WHITE_LABELING',
    'LIVE_MONITORING', 'DETAILED_MONITORING', 'ORGANIZATION_MANAGEMENT',
    'API_ACCESS', 'SSO', 'DIRECT_MESSAGES', 'ORGANIZATION_CHAT', 'CHAT_GROUPS',
] as const;

/**
 * Keys code asks for that are NOT in the system catalogue. A plan can only include them once a
 * Super Admin defines the feature and maps it to plans (a commercial decision, not made here).
 */
export const UNCATALOGUED_FEATURE_KEYS = ['USER_REVIEW_LINKS'] as const;

/**
 * Approved legacy aliases: names the previous filter accepted as the SAME feature. Each maps to
 * one catalogue key. Substring matches (anything containing USER, TASK, MEET, EMAIL, REVIEW…) are
 * deliberately not here.
 */
export const APPROVED_FEATURE_ALIASES: Readonly<Record<string, string>> = {
    QUICK_MEETING: 'QUICK_MEETINGS',
    GOOGLE_MEET_INTEGRATION: 'GOOGLE_MEET',
    TEAMS: 'MS_TEAMS',
    TEAMS_MEET: 'MS_TEAMS',
    MICROSOFT_TEAMS: 'MS_TEAMS',
    MICROSOFT_TEAMS_INTEGRATION: 'MS_TEAMS',
    CUSTOM_EMAIL: 'CUSTOM_COMPANY_EMAIL',
    CUSTOM_EMAIL_SENDER: 'CUSTOM_COMPANY_EMAIL',
    CUSTOM_COMPANY_EMAIL_SENDER: 'CUSTOM_COMPANY_EMAIL',
    COMPANY_EMAIL: 'CUSTOM_COMPANY_EMAIL',
    INVITATION_EMAIL: 'CUSTOM_COMPANY_EMAIL',
    INVITAION_EMAIL: 'CUSTOM_COMPANY_EMAIL',
    CUSTOM_THEME: 'CUSTOM_COMPANY_THEME',
    CUSTOM_BRANDING: 'CUSTOM_COMPANY_THEME',
    USER_REVIEW: 'USER_REVIEW_LINKS',
    MAX_USERS: 'USERS',
    USER_LIMIT: 'USERS',
    EMPLOYEES: 'USERS',
    MAX_EMPLOYEES: 'USERS',
    SEATS: 'USERS',
    MAX_PROJECTS: 'PROJECTS',
    PROJECT_LIMIT: 'PROJECTS',
    ACTIVE_PROJECTS: 'PROJECTS',
    MAX_TASKS: 'TASKS',
    TASK_LIMIT: 'TASKS',
    TASKS_PER_PROJECT: 'TASKS',
    MAX_STORAGE: 'STORAGE',
    STORAGE_LIMIT: 'STORAGE',
    STORAGE_GB: 'STORAGE',
    STORAGE_LIMIT_GB: 'STORAGE',
    MAX_STORAGE_GB: 'STORAGE',
};

/** Upper case; runs of spaces, hyphens and underscores become one "_"; trimmed. */
export function canonicalFeatureKey(key: unknown): string {
    return String(key ?? '').trim().toUpperCase().replace(/[\s_-]+/g, '_').replace(/^_+|_+$/g, '');
}

/** The catalogue key a requested key stands for: itself, or the key its approved alias names. */
export function targetFeatureKey(key: unknown): string {
    const canonical = canonicalFeatureKey(key);
    return APPROVED_FEATURE_ALIASES[canonical] ?? canonical;
}

/**
 * Stored spellings that may stand for `target` (for one exact lookup): the key, its approved
 * aliases, each with "_", " ", "-" and no separator. Order: the key itself first.
 */
export function featureKeySpellings(target: string): string[] {
    const canonical = canonicalFeatureKey(target);
    const names = [canonical, ...Object.entries(APPROVED_FEATURE_ALIASES).filter(([, to]) => to === canonical).map(([from]) => from)];
    const out = new Set<string>();
    for (const name of names) {
        out.add(name);
        out.add(name.replace(/_/g, ' '));
        out.add(name.replace(/_/g, '-'));
        out.add(name.replace(/_/g, ''));
    }
    return [...out];
}

export type FeatureKeyResolution =
    | { status: 'EXACT'; requested: string; key: string }
    | { status: 'ALIAS'; requested: string; key: string; via: string }
    | { status: 'UNRESOLVED'; requested: string; key: null; reason: 'NOT_DEFINED' | 'AMBIGUOUS' };

/**
 * Resolves a requested key against the keys that exist (Feature.key values, as stored).
 * A stored key matches when its canonical form, or the key its approved alias names, equals the
 * target. Exactly one stored key equal to the target wins; otherwise one alias match; several
 * different alias matches are AMBIGUOUS (unresolved, never a guess).
 */
export function resolveFeatureKey(requested: unknown, storedKeys: Iterable<string>): FeatureKeyResolution {
    const req = String(requested ?? '');
    const target = targetFeatureKey(req);
    if (!target) return { status: 'UNRESOLVED', requested: req, key: null, reason: 'NOT_DEFINED' };
    const exact: string[] = [];
    const viaAlias: string[] = [];
    for (const stored of storedKeys) {
        const canonical = canonicalFeatureKey(stored);
        if (canonical === target) exact.push(stored);
        else if (APPROVED_FEATURE_ALIASES[canonical] === target) viaAlias.push(stored);
    }
    const literal = exact.find((k) => k === target) ?? (exact.length === 1 ? exact[0] : undefined);
    if (literal) {
        // EXACT: the requested key names the feature (any spelling); ALIAS: it is an approved synonym.
        const asked = canonicalFeatureKey(req);
        return asked === target
            ? { status: 'EXACT', requested: req, key: literal }
            : { status: 'ALIAS', requested: req, key: literal, via: asked };
    }
    if (exact.length > 1) return { status: 'UNRESOLVED', requested: req, key: null, reason: 'AMBIGUOUS' };
    if (viaAlias.length === 1) return { status: 'ALIAS', requested: req, key: viaAlias[0], via: viaAlias[0] };
    if (viaAlias.length > 1) return { status: 'UNRESOLVED', requested: req, key: null, reason: 'AMBIGUOUS' };
    return { status: 'UNRESOLVED', requested: req, key: null, reason: 'NOT_DEFINED' };
}

/**
 * The previous filter's candidate names (EntitlementService.getFeatureKeyFilter before PR 10),
 * kept for rule entitlement-resolution off and shadow and for the impact report. Partial-text
 * rules included, as they were.
 */
export function legacyFeatureKeyCandidates(featureKey: string): string[] {
    const upper = (featureKey || '').trim().toUpperCase();
    const candidates = new Set<string>([
        upper,
        upper.replace(/[\s-]+/g, '_'),
        upper.replace(/[_\s-]+/g, ' '),
        upper.replace(/[_\s-]+/g, '-'),
        upper.replace(/[_\s-]+/g, ''),
    ]);
    const add = (...names: string[]) => names.forEach((n) => candidates.add(n));
    if (upper.includes('GOOGLE') || upper.includes('MEET')) add('GOOGLE_MEET', 'GOOGLE MEET', 'GOOGLE-MEET', 'GOOGLEMEET', 'GOOGLE_MEET_INTEGRATION', 'GOOGLE MEET INTEGRATION');
    if (upper.includes('TEAM') || upper.includes('MS_TEAMS') || upper.includes('MICROSOFT')) {
        add('MS_TEAMS', 'MS TEAMS', 'MS-TEAMS', 'TEAMS_MEET', 'TEAMS MEET', 'TEAMS-MEET', 'MICROSOFT_TEAMS', 'MICROSOFT TEAMS', 'TEAMS', 'MICROSOFT_TEAMS_INTEGRATION', 'MICROSOFT TEAMS INTEGRATION');
    }
    if (upper.includes('QUICK')) add('QUICK_MEETINGS', 'QUICK MEETINGS', 'QUICK_MEETING', 'QUICK MEETING');
    if (upper.includes('EMAIL') || upper.includes('CUSTOM_COMPANY_EMAIL') || upper.includes('CUSTOM_EMAIL') || upper.includes('INVITATION') || upper.includes('INVITAION')) {
        add('CUSTOM_COMPANY_EMAIL', 'CUSTOM COMPANY EMAIL', 'CUSTOM-COMPANY-EMAIL', 'CUSTOM_EMAIL', 'CUSTOM EMAIL', 'CUSTOM_EMAIL_SENDER',
            'CUSTOM COMPANY EMAIL SENDER', 'INVITATION EMAIL', 'INVITATION_EMAIL', 'INVITAION EMAIL', 'INVITAION_EMAIL', 'COMPANY_EMAIL', 'COMPANY EMAIL');
    }
    if (upper.includes('LIVE') && upper.includes('MONITOR')) add('LIVE_MONITORING', 'LIVE MONITORING', 'LIVEMONITORING');
    if (upper.includes('DETAILED') && upper.includes('MONITOR')) add('DETAILED_MONITORING', 'DETAILED MONITORING', 'DETAILEDMONITORING');
    if (upper.includes('THEME') || upper.includes('BRANDING')) add('CUSTOM_COMPANY_THEME', 'CUSTOM COMPANY THEME', 'CUSTOM_THEME', 'CUSTOM THEME', 'CUSTOM_BRANDING', 'CUSTOM BRANDING');
    if (upper.includes('REVIEW')) add('USER_REVIEW_LINKS', 'USER REVIEW LINKS', 'USER_REVIEW', 'USER REVIEW');
    if (upper.includes('USER') || upper.includes('MEMBER') || upper.includes('EMPLOYEE') || upper.includes('SEAT')) {
        add('USERS', 'MAX_USERS', 'MAX USERS', 'USER_LIMIT', 'USER LIMIT', 'EMPLOYEES', 'MAX_EMPLOYEES', 'SEATS');
    }
    if (upper.includes('PROJECT')) add('PROJECTS', 'MAX_PROJECTS', 'MAX PROJECTS', 'PROJECT_LIMIT', 'PROJECT LIMIT', 'ACTIVE_PROJECTS');
    if (upper.includes('TASK')) add('TASKS', 'MAX_TASKS', 'MAX TASKS', 'TASK_LIMIT', 'TASK LIMIT', 'TASKS_PER_PROJECT');
    if (upper.includes('STORAGE') || upper.includes('DISK') || upper.includes('FILE_STORAGE')) {
        add('STORAGE', 'MAX_STORAGE', 'MAX STORAGE', 'STORAGE_LIMIT', 'STORAGE LIMIT', 'STORAGE_GB', 'STORAGE_LIMIT_GB', 'MAX_STORAGE_GB');
    }
    return [...candidates];
}

/** The previous Mongo filter, unchanged (getFeatureKeyFilter). */
export function legacyFeatureKeyFilter(featureKey: string) {
    const candidateArray = legacyFeatureKeyCandidates(featureKey);
    const regexPatterns = candidateArray.map((c) => `^${c.replace(/[_\s-]+/g, '[-_\\s]?')}$`).join('|');
    return {
        $or: [
            { key: { $in: candidateArray } },
            { key: { $regex: new RegExp(`^(${regexPatterns})$`, 'i') } },
        ],
    };
}

/** The exact filter: the target key and its approved spellings only. */
export function exactFeatureKeyFilter(featureKey: string) {
    return { key: { $in: featureKeySpellings(targetFeatureKey(featureKey)) } };
}

/** Keys preserved on the legacy match while enforcing (ENTITLEMENT_PRESERVED_LEGACY_KEYS). */
export function parsePreservedKeys(text: string | undefined): Set<string> {
    const raw = (text ?? '').trim();
    if (!raw || raw.toLowerCase() === 'none') return new Set();
    return new Set(raw.split(',').map((k) => targetFeatureKey(k)).filter(Boolean));
}
