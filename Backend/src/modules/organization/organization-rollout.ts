/**
 * Rollout of the organization foundation (ORG 1), rule `organization-foundation`.
 *
 *   off     (default) the Department endpoints answer 404 ORGANIZATION_FOUNDATION_DISABLED,
 *           except GET /departments/access, which says `enabled: false` so screens hide the
 *           navigation. Nothing else changes: teams, designations and every existing endpoint
 *           behave exactly as before in every mode.
 *   pilot   on only for the companies in ORGANIZATION_FOUNDATION_COMPANIES
 *   on      on for every company
 *   plan    on for the companies whose plan includes ORGANIZATION_MANAGEMENT (organization-plan.ts);
 *           their organization rules are enforced unless ACCESS_RULES_* says otherwise
 *
 * Independent of the access rules (access-rules.ts) and the snapshot rollout: it never changes
 * their modes (except in plan mode, above) and they never change it. It only opens read-only endpoints; it grants nothing and
 * enables no permission inheritance. Only plan mode involves plans and subscriptions.
 *
 * Read once at startup. Unknown modes and invalid ids are ignored with a warning: a typo never
 * switches anything on.
 */
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { enforceForCompanies } from '../access-control/access-rules';

export const ORGANIZATION_FOUNDATION_RULE = 'organization-foundation' as const;
export type OrganizationFoundationMode = 'off' | 'pilot' | 'on' | 'plan';
const MODES: readonly OrganizationFoundationMode[] = ['off', 'pilot', 'on', 'plan'];
const OBJECT_ID_TEXT = /^[a-f0-9]{24}$/i;

export function parseOrganizationFoundation(modeText: string | undefined, companiesText: string | undefined): {
    mode: OrganizationFoundationMode;
    companies: Set<string>;
    invalidMode: boolean;
    ignoredIds: number;
} {
    const value = (modeText || '').trim().toLowerCase();
    const invalidMode = value !== '' && !MODES.includes(value as OrganizationFoundationMode);
    const mode: OrganizationFoundationMode = !value || invalidMode ? 'off' : (value as OrganizationFoundationMode);
    const companies = new Set<string>();
    let ignoredIds = 0;
    for (const id of (companiesText || '').split(/[|,;]/).map((part) => part.trim()).filter(Boolean)) {
        if (OBJECT_ID_TEXT.test(id)) companies.add(id.toLowerCase());
        else ignoredIds++;
    }
    return { mode, companies, invalidMode, ignoredIds };
}

const parsed = parseOrganizationFoundation(env.ORGANIZATION_FOUNDATION_MODE, env.ORGANIZATION_FOUNDATION_COMPANIES);
if (parsed.invalidMode) {
    logger.warn({ knownModes: MODES }, '[OrganizationFoundation] Unknown ORGANIZATION_FOUNDATION_MODE ignored; foundation is off');
}
if (parsed.ignoredIds > 0) {
    logger.warn({ ignoredCount: parsed.ignoredIds }, '[OrganizationFoundation] Invalid company ids ignored');
}

let mode: OrganizationFoundationMode = parsed.mode;
let pilotCompanies: Set<string> = parsed.companies;
let planCompanies: ReadonlySet<string> = new Set();

export const organizationFoundationMode = (): OrganizationFoundationMode => mode;

/** Whether the foundation is on for this company. */
export function isOrganizationFoundationEnabled(companyId: unknown): boolean {
    if (mode === 'on') return true;
    if (mode === 'off' || companyId === undefined || companyId === null) return false;
    return (mode === 'plan' ? planCompanies : pilotCompanies).has(String(companyId).toLowerCase());
}

/** Plan mode: the companies whose plan includes the feature, kept up to date by organization-plan.ts. */
export function setPlanCompanies(companies: Iterable<string>): void {
    planCompanies = new Set([...companies].map((id) => id.toLowerCase()));
}

// Someone whose plan includes these features gets them working, without a list of companies to maintain.
enforceForCompanies(
    ['organization-permissions', 'organization-delegation', 'organization-approvals'],
    (companyId) => mode === 'plan' && isOrganizationFoundationEnabled(companyId)
);

/** Tests only: switches the mode (and pilot list) inside a running process. @returns the previous state */
export function setOrganizationFoundationForTests(next: OrganizationFoundationMode, companies: string[] = []): { mode: OrganizationFoundationMode; companies: string[] } {
    if (process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
        throw new Error('setOrganizationFoundationForTests is only available in tests');
    }
    const previous = { mode, companies: [...pilotCompanies] };
    mode = next;
    pilotCompanies = new Set(companies.map((id) => id.toLowerCase()));
    return previous;
}
