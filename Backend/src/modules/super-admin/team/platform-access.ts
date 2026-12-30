import { User } from '../../users/user.model';
import { AppError } from '../../../utils/AppError';

/**
 * Platform staff. Every one of them has the system role SUPER_ADMIN, which skips all permission
 * checks, so what a role may do is decided here, once, for every request (`authenticate`).
 * Anything not listed is refused.
 */
export const PLATFORM_ROLES = ['OWNER', 'SUPPORT', 'FINANCE', 'READ_ONLY'] as const;
export type PlatformRole = (typeof PLATFORM_ROLES)[number];

/** Accounts from before staff roles existed have none saved: they keep full access. */
export const platformRoleOf = (user: { platformRole?: string | null } | null | undefined): PlatformRole => {
    const role = user?.platformRole;
    if (!role) return 'OWNER';
    return (PLATFORM_ROLES as readonly string[]).includes(role) ? (role as PlatformRole) : 'READ_ONLY';
};

const ID = '[^/]+';
const area = (pattern: string) => new RegExp(`^/superadmin/${pattern}/?$`);

/** Own account, own notifications, and what every page needs. */
const OWN: [string, RegExp][] = [
    ['*', /^\/auth\/(?!impersonation(\/|$))/],
    ['*', /^\/(member\/|user\/)?profile(\/|$)/],
    ['*', /^\/notifications(\/|$)/],
    ['*', /^\/superadmin\/notifications(\/|$)/],
    ['GET', /^\/(tenant\/config|(public\/)?branding(\/resolve)?|health)\/?$/],
    ['GET', /^\/(public|notification-sounds)(\/|$)/],
];

const READ: RegExp[] = [
    area('overview/summary'),
    area('getcompanies'),
    area(`companies(/${ID}(/(statistics|overview|users|projects|subscription(/plan-requests)?|branding|calendar/(workforce|options)|breaks(/(report|options|policy))?))?)?`),
    area(`users(/${ID}(/(statistics|activity|permissions|edit-options))?)?`),
    area(`projects(/${ID}(/statistics)?)?`),
    area('analytics/.+'),
    area(`subscriptions(/(summary|company/${ID}))?`),
    // Not /payments/export: see FINANCE.
    area(`payments(/(?!export)${ID}|/companies/${ID}/overview)?`),
    area('plans(/.*)?'),
    area('features(/.*)?'),
    area('security/(summary|sessions|events)'),
    // Not /audit/logs/export: a copy of the whole log leaves the platform.
    area(`audit/logs(/(?!export)${ID})?`),
    area(`companies/${ID}/feature-overrides`),
    area(`communications/(overview|companies(/${ID})?)`),
    area('coupons'),
    area(`webhook-events(/${ID})?`),
    area('jobs'),
    area('signups'),
    area('backups'),
    area('company-health'),
    area('weekly-report'),
    area('legal'),
    area('emails/(log|templates)'),
    area(`support-tickets(/${ID})?`),
    area(`contact-messages(/${ID})?`),
    area('audit-logs(/.*)?'),
    area('impersonation/(current|history)'),
    area('system-health(/.*)?'),
    area('notification-sounds(/.*)?'),
    area('announcements'),
    area(`account-recovery-requests(/${ID})?`),
    /^\/global-search(\/|$)/,
    area('global-search(/.*)?'),
];

const EXTRA: Record<Exclude<PlatformRole, 'OWNER'>, [string, RegExp][]> = {
    READ_ONLY: [],
    SUPPORT: [
        ['PATCH', area(`users/${ID}(/status)?`)],
        ['PUT', area(`users/${ID}`)],
        ['POST', area(`users/${ID}/(logout-all|reset-password)`)],
        ['POST', area(`companies/${ID}/admin/reset-password`)],
        ['POST', area(`impersonation/start(/${ID})?`)],
        ['POST', area(`account-recovery-requests/${ID}/(approve|reject)`)],
        ['DELETE', area(`security/sessions/${ID}`)],
        ['*', area('support-tickets(/.*)?')],
        ['*', area('contact-messages(/.*)?')],
        ['POST', area(`signups/${ID}/(approve|reject)`)],
    ],
    FINANCE: [
        ['GET', area('payments/export')],
        ['GET', area('exports/(subscriptions|revenue)')],
        ['*', area('payments(/.*)?')],
        ['*', area('subscriptions(/.*)?')],
        ['*', area(`companies/${ID}/subscription(/.*)?`)],
        ['PATCH', area(`companies/${ID}/billing-discount`)],
        ['*', area(`companies/${ID}/feature-overrides/${ID}`)],
        ['*', area('coupons(/.*)?')],
        ['POST', area(`webhook-events/${ID}/retry`)],
        ['GET', area('platform-settings')],
        ['PUT', area('platform-settings/billing')],
    ],
};

/** `/api/v1/super-admin/Users?x=1` → `/superadmin/users`: one spelling for every alias of a route. */
function normalise(url: string): string {
    return url
        .split('?')[0]
        .toLowerCase()
        .replace(/^\/public\/api\//, '/api/')
        .replace(/^\/api(?=\/)/, '')
        .replace(/^\/v1(?=\/)/, '')
        .replace(/^\/super-admin(?=\/|$)/, '/superadmin');
}

export function isPlatformPath(url: string): boolean {
    return /^\/superadmin(\/|$)/.test(normalise(url));
}

export function platformRoleAllows(role: PlatformRole, method: string, url: string): boolean {
    if (role === 'OWNER') return true;
    const path = normalise(url);
    const verb = method.toUpperCase() === 'HEAD' ? 'GET' : method.toUpperCase();
    const matches = ([m, r]: [string, RegExp]) => (m === '*' || m === verb) && r.test(path);
    return OWN.some(matches) || (verb === 'GET' && READ.some((r) => r.test(path))) || EXTRA[role].some(matches);
}

export const canImpersonate = (role: PlatformRole): boolean => role === 'OWNER' || role === 'SUPPORT';

/** Only an owner may change a platform account: support could otherwise take over an owner's login. */
export async function assertMayManageAccount(actorId: string, targetUserId: string): Promise<void> {
    const target: any = await User.findById(targetUserId).select('role').populate('role', 'name').lean();
    if (target?.role?.name !== 'SUPER_ADMIN') return;
    const actor: any = await User.findById(actorId).select('platformRole').lean();
    if (!actor || platformRoleOf(actor) !== 'OWNER') throw AppError.forbidden('Only a platform owner can change this account.');
}
