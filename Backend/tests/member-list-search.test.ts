/**
 * ORG 12.1J (found in browser verification): the people lists (employees, managers, clients)
 * searched 'user.name' after the pipeline had already projected it to `name`, so a search by name
 * found nobody; only e-mail matched. Searching by name, by e-mail, and pending invitations by
 * e-mail must all work, and the search must stay inside the company.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

describe('member list search (ORG 12.1J)', () => {
    let f: AccessFixture;
    let MemberService: typeof import('../src/modules/companyadmin/members/member.service').MemberService;

    beforeAll(async () => {
        f = await createAccessFixture();
        ({ MemberService } = await import('../src/modules/companyadmin/members/member.service'));
        const Invitation = (await import('../src/modules/companyadmin/invitations/invitation.model')).default as any;
        const { User, CompanyMember, Role } = f.models as any;
        const role = await Role.findOne({ name: 'User' });
        const add = async (company: any, name: string, email: string) => {
            const u = await User.create({ name, email, password: 'x'.repeat(20), role: role._id, companyId: company._id });
            await CompanyMember.create({ companyId: company._id, userId: u._id, memberType: 'EMPLOYEE', roleId: new Types.ObjectId(), designationId: new Types.ObjectId() });
        };
        await add(f.companyA, 'Farah Frontend', 'fe.member@search.example');
        await add(f.companyA, 'Ben Backend', 'be.member@search.example');
        await add(f.companyB, 'Farah Elsewhere', 'farah@other.example');
        await Invitation.collection.insertOne({
            companyId: f.companyA._id, memberType: 'EMPLOYEE', email: 'invited.farah@search.example', status: 'PENDING',
            token: 'synthetic-token', expiresAt: new Date(Date.now() + 86_400_000), createdAt: new Date(),
        });
    }, DATABASE_START_TIMEOUT_MS);

    afterAll(async () => { await f?.stop(); }, 60_000);

    const search = (search: string) => MemberService.getMembers({ companyId: String(f.companyA._id), memberType: 'EMPLOYEE', search } as any);
    const emails = (r: any) => (r.data ?? r.members ?? r.items ?? []).map((m: any) => m.email).sort();

    it('finds a person by name, any case, by a part of the name', async () => {
        expect(emails(await search('Farah'))).toContain('fe.member@search.example');
        expect(emails(await search('farah front'))).toEqual(['fe.member@search.example']);
        expect(emails(await search('backend'))).toEqual(['be.member@search.example']);
    });

    it('still finds people by e-mail, and pending invitations by e-mail', async () => {
        expect(emails(await search('be.member@'))).toEqual(['be.member@search.example']);
        expect(emails(await search('invited.farah'))).toEqual(['invited.farah@search.example']);
    });

    it('never returns people of another company', async () => {
        expect(emails(await search('Farah'))).not.toContain('farah@other.example');
        expect(emails(await search('Elsewhere'))).toEqual([]);
    });

    it('treats the search as text, not a pattern', async () => {
        expect(emails(await search('.*'))).toEqual([]);
    });
});
