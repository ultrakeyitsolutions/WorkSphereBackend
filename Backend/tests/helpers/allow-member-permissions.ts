/**
 * For tests that stub authorization and mock the database (no CompanyMember to read): the
 * member-permissions rule answers "held" there, so they keep testing what they test in every
 * rule mode. Without it, enforce refuses (a failed lookup fails closed).
 *
 * The rule itself is tested against a real database in tests/access-permissions-pr7.*.test.ts,
 * and the engine's answer (rule access-engine, PR 8) in tests/access-engine.*.test.ts. With
 * access-engine enforced, require() takes the engine's answer, so that one is stubbed as well.
 *
 *   vi.mock('../src/modules/access-control/member-permission.service', async (importOriginal) =>
 *       (await import('./helpers/allow-member-permissions')).allowMemberPermissions(importOriginal));
 */
export async function allowMemberPermissions(importOriginal: () => Promise<any>) {
    const actual = await importOriginal();
    const Real = actual.MemberPermissionService;
    class Held extends Real {
        static async holds(): Promise<boolean> {
            return true;
        }
    }
    const { AccessControlService } = await import('../../src/modules/access-control/access-control.service');
    const { allow } = await import('../../src/modules/access-control/access-decision');
    AccessControlService.decideMemberPermissionHeld = async (_user: unknown, permission: string) =>
        allow({ layer: 'PERMISSION', policy: 'MEMBER_PERMISSION', permission });
    return { ...actual, MemberPermissionService: Held };
}
