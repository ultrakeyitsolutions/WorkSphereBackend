import { DEFAULT_ON_MEMBER_PERMISSION_NAMES } from '../../database/seeds/seed-roles';

const ADMIN_ROLE_NAMES = new Set(['ADMIN', 'SUPER_ADMIN', 'COMPANY_ADMIN']);
const OBJECT_ID = /^[a-f0-9]{24}$/i;

/** Permission name from a populated Permission doc or a plain name string (unpopulated ids are skipped). */
const permissionName = (p: unknown): string => {
    if (p && typeof p === 'object') return String((p as { name?: unknown }).name ?? '');
    if (typeof p === 'string' && !OBJECT_ID.test(p)) return p;
    return '';
};

const names = (list: unknown): string[] =>
    (Array.isArray(list) ? list : []).map(permissionName).filter(Boolean);

export const isAdminRoleName = (roleName: string | undefined | null): boolean =>
    ADMIN_ROLE_NAMES.has(String(roleName || '').toUpperCase());

export interface EffectivePermissions {
    roleName: string;
    baseRolePermissions: string[];
    grantedPermissions: string[];
    revokedPermissions: string[];
    effectivePermissions: string[];
}

/**
 * The single rule for what a user may do:
 *   role permissions
 *   + default-on member permissions (Create / Edit project, Quick meetings) for every non-admin role
 *   + permissions a Company Admin granted to this user
 *   − permissions a Company Admin revoked from this user.
 *
 * The default-on set is applied here rather than relying on each role document in the
 * database, so roles created before those permissions became defaults behave the same
 * as new ones. Revokes still win, so an admin can switch any of them off per member.
 *
 * `user` needs `role` populated with `permissions` (names), and `grantedPermissions` /
 * `revokedPermissions` populated (names).
 */
export function computeEffectivePermissions(user: any): EffectivePermissions {
    const role = user?.role;
    const roleName = typeof role === 'string' ? role : role?.name || '';

    const baseRolePermissions = names(role?.permissions);
    const grantedPermissions = names(user?.grantedPermissions);
    const revokedPermissions = names(user?.revokedPermissions);

    const effective = new Set(baseRolePermissions);
    if (roleName && !isAdminRoleName(roleName)) {
        DEFAULT_ON_MEMBER_PERMISSION_NAMES.forEach((p) => effective.add(p));
    }
    grantedPermissions.forEach((p) => effective.add(p));
    revokedPermissions.forEach((p) => effective.delete(p));

    return {
        roleName,
        baseRolePermissions,
        grantedPermissions,
        revokedPermissions,
        effectivePermissions: Array.from(effective),
    };
}
