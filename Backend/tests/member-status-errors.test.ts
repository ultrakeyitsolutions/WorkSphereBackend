/**
 * ORG 12.1J (found by the end-to-end cross-company workflow): changing a member's status answered
 * 500 for "member not found" (for example a member of another company) and for the guarded cases.
 * They are client errors: 404 / 403 / 400, and nothing changes.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

describe('member status errors (ORG 12.1J)', () => {
    let f: AccessFixture;
    let MemberService: typeof import('../src/modules/companyadmin/members/member.service').MemberService;
    let memberA = '';
    let memberB = '';

    beforeAll(async () => {
        f = await createAccessFixture();
        ({ MemberService } = await import('../src/modules/companyadmin/members/member.service'));
        const { User, CompanyMember, Role } = f.models as any;
        const role = await Role.findOne({ name: 'User' });
        const add = async (company: any, email: string) => {
            const u = await User.create({ name: email, email, password: 'x'.repeat(20), role: role._id, companyId: company._id });
            const m = await CompanyMember.create({ companyId: company._id, userId: u._id, memberType: 'EMPLOYEE', roleId: new Types.ObjectId(), designationId: new Types.ObjectId() });
            return String(m._id);
        };
        memberA = await add(f.companyA, 'a@status.example');
        memberB = await add(f.companyB, 'b@status.example');
    }, DATABASE_START_TIMEOUT_MS);

    afterAll(async () => { await f?.stop(); }, 60_000);

    const statusOf = (p: Promise<unknown>) => p.then(() => 200, (e: any) => e?.statusCode ?? 500);

    it('a member of another company is not found (404) and keeps its status', async () => {
        expect(await statusOf(MemberService.updateMemberStatus(f.companyId, memberB, 'SUSPENDED', f.actors.admin.userId))).toBe(404);
        const { CompanyMember } = f.models as any;
        expect((await CompanyMember.findById(memberB).lean()).status).toBe('ACTIVE');
    });

    it('an unknown status is a bad request (400)', async () => {
        expect(await statusOf(MemberService.updateMemberStatus(f.companyId, memberA, 'ON_HOLIDAY', f.actors.admin.userId))).toBe(400);
    });

    it('changing one\'s own status is forbidden (403)', async () => {
        const { CompanyMember } = f.models as any;
        const own: any = await CompanyMember.findOne({ companyId: f.companyA._id, userId: f.actors.member.userId }).lean();
        expect(await statusOf(MemberService.updateMemberStatus(f.companyId, String(own._id), 'SUSPENDED', f.actors.member.userId))).toBe(403);
    });

    it('a valid change still works', async () => {
        expect(await statusOf(MemberService.updateMemberStatus(f.companyId, memberA, 'SUSPENDED', f.actors.admin.userId))).toBe(200);
        expect(await statusOf(MemberService.updateMemberStatus(f.companyId, memberA, 'ACTIVE', f.actors.admin.userId))).toBe(200);
    });
});
