/**
 * Company-specific permission overrides (PR 9, rule `company-member-permissions`): which
 * grants and revocations apply to a person IN ONE COMPANY. Pure functions, no database access:
 * the reads happen in actor.service.ts (one membership read, shared with the company role)
 * and the writes in membership-permissions.service.ts.
 *
 * Storage
 *   account level  User.grantedPermissions / revokedPermissions (before PR 9: applied in every
 *                  company the person belongs to; only the home company's admins could edit them)
 *   membership     CompanyMember.grantedPermissions / revokedPermissions (keys), authoritative
 *                  for that company once `permissionVersion` is set, even when both are empty
 *
 * Which lists apply (compatibility policy, docs/ACCESS_CONTROL_BASELINE.md "PR 9"):
 *
 *   rule off / shadow (decides)     account grants; account revocations, plus the revocations of
 *                                   a migrated membership (a rollback never gives back what was
 *                                   revoked in this company)
 *   rule enforce, migrated          the membership's own lists, nothing from the account
 *   rule enforce, not migrated,     the account lists: they were set by this company's admins
 *     home company                  (the only company allowed to edit them)
 *   rule enforce, not migrated,     no account grants (never carried into another company);
 *     another company               account revocations kept (no restriction silently lifted)
 *
 * Revocation always wins over a grant of the same key.
 */
import { computeEffectivePermissions } from '../permissions/effective-permissions';

export const COMPANY_MEMBER_PERMISSIONS_RULE = 'company-member-permissions' as const;

/** Where the lists that applied came from (explanations, shadow logs). */
export type OverrideSource =
    | 'ACCOUNT'
    | 'MEMBERSHIP'
    | 'ACCOUNT_HOME_COMPANY'
    | 'ACCOUNT_RESTRICTIONS_ONLY';

export interface OverrideLists {
    granted: string[];
    revoked: string[];
}

export interface MembershipOverrides extends OverrideLists {
    /** null: not migrated (no membership-level storage yet). */
    version: number | null;
    /**
     * The account is marked `membershipPermissionsSince`: a Company Admin has edited
     * company-specific lists, which may now differ from the account's (PR 10A2).
     */
    marked?: boolean;
}

export interface ResolvedOverrides extends OverrideLists {
    source: OverrideSource;
    /** The membership holds company-specific storage. */
    migrated: boolean;
}

const unique = (list: string[]): string[] => [...new Set(list.filter(Boolean))];

/** Revocation wins: a key in both lists is only revoked. */
function normalized(granted: string[], revoked: string[]): OverrideLists {
    const revokedSet = new Set(unique(revoked));
    return { granted: unique(granted).filter((key) => !revokedSet.has(key)), revoked: [...revokedSet] };
}

export const isMigrated = (membership: { version?: number | null } | null | undefined): boolean =>
    typeof membership?.version === 'number' && membership.version >= 1;

/**
 * The overrides that apply in one company.
 * @param policy  `account`: the rule is off or in shadow (account lists decide);
 *                `company`: the rule is enforced
 * @param account the account-level lists (permission names)
 * @param membership the membership's own lists, or null without a membership record
 * @param isHome  the company is the account's home company (User.companyId)
 */
export function resolveOverrides(
    policy: 'account' | 'company',
    account: OverrideLists,
    membership: MembershipOverrides | null,
    isHome: boolean
): ResolvedOverrides {
    const migrated = isMigrated(membership);
    if (policy === 'account') {
        // Rollback (rule off or shadow): never more than the account lists. For a marked account
        // with a migrated membership, an account grant applies only where this company's
        // membership also holds it, so a grant a Company Admin removed while the rule was
        // enforced does not return (PR 10A2); the membership's revocations are kept as well.
        const granted = migrated && membership!.marked ? account.granted.filter((key) => membership!.granted.includes(key)) : account.granted;
        const lists = normalized(granted, [...account.revoked, ...(migrated ? membership!.revoked : [])]);
        return { ...lists, source: 'ACCOUNT', migrated };
    }
    if (migrated) return { ...normalized(membership!.granted, membership!.revoked), source: 'MEMBERSHIP', migrated };
    if (isHome) return { ...normalized(account.granted, account.revoked), source: 'ACCOUNT_HOME_COMPANY', migrated };
    return { ...normalized([], account.revoked), source: 'ACCOUNT_RESTRICTIONS_ONLY', migrated };
}

/**
 * Effective permissions with each set of overrides, for the same role: what the company-specific
 * answer would add or remove. Keys only, for counting; never logged.
 */
export function overrideDifference(role: unknown, before: OverrideLists, after: OverrideLists): { lost: string[]; gained: string[] } {
    const effective = (lists: OverrideLists) =>
        new Set(computeEffectivePermissions({ role, grantedPermissions: lists.granted, revokedPermissions: lists.revoked }).effectivePermissions);
    const a = effective(before);
    const b = effective(after);
    return { lost: [...a].filter((key) => !b.has(key)), gained: [...b].filter((key) => !a.has(key)) };
}

export const sameLists = (a: OverrideLists, b: OverrideLists): boolean => {
    const same = (x: string[], y: string[]) => {
        const sx = new Set(x);
        const sy = new Set(y);
        return sx.size === sy.size && [...sx].every((k) => sy.has(k));
    };
    return same(a.granted, b.granted) && same(a.revoked, b.revoked);
};
