import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import { Types } from 'mongoose';
import designationRoutes from '../src/modules/companyadmin/invitations/designation/designation.routes';
import { Designation } from '../src/modules/companyadmin/invitations/designation/designation.model';
import { CompanyRole } from '../src/modules/companyadmin/invitations/roles/company-role.model';
import { CompanyRoleService } from '../src/modules/companyadmin/invitations/roles/company-role.service';
import { CompanyMember } from '../src/modules/companyadmin/invitations/company-member.model';
import { Invitation } from '../src/modules/companyadmin/invitations/invitation.model';

const companyId = new Types.ObjectId();
const userId = new Types.ObjectId();

/** App with a stub auth step that sets req.user like the real JWT middleware does */
function buildApp(role: string) {
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
        req.user = { userId: String(userId), companyId: String(companyId), role };
        next();
    });
    app.use('/designations', designationRoutes);
    app.use((err: any, _req: any, res: any, _next: any) => res.status(500).json({ message: err.message }));
    return app;
}

const admin = buildApp('COMPANY_ADMIN');
const employee = buildApp('User');

const findChain = (items: any[]) => ({ sort: () => ({ lean: () => Promise.resolve(items) }) }) as any;
const leanOf = (value: any) => ({ lean: () => Promise.resolve(value) }) as any;

/** Mock usage counts: member aggregate first, invitation aggregate second */
function mockUsage(members: any[] = [], invites: any[] = []) {
    vi.spyOn(CompanyMember, 'aggregate').mockResolvedValue(members as any);
    vi.spyOn(Invitation, 'aggregate').mockResolvedValue(invites as any);
}

function fakeDoc(fields: Record<string, any>) {
    const doc: any = { _id: new Types.ObjectId(), companyId, isActive: true, ...fields };
    doc.save = vi.fn().mockResolvedValue(doc);
    doc.toObject = () => {
        const { save, toObject, ...rest } = doc;
        return rest;
    };
    return doc;
}

beforeEach(() => mockUsage());
afterEach(() => vi.restoreAllMocks());

describe('Teams → Designations tab API', () => {
    it('lets any company member list designations, with member and invite counts', async () => {
        const d1 = { _id: new Types.ObjectId(), companyId, name: 'Engineer', isActive: true };
        const d2 = { _id: new Types.ObjectId(), companyId, name: 'Designer', isActive: false };
        const findSpy = vi.spyOn(Designation, 'find').mockReturnValue(findChain([d1, d2]));
        mockUsage([{ _id: d1._id, count: 3 }], [{ _id: d2._id, count: 1 }]);

        const res = await request(employee).get('/designations?search=eng&status=active');

        expect(res.status).toBe(200);
        expect(findSpy).toHaveBeenCalledWith(expect.objectContaining({
            companyId,
            isActive: true,
            name: { $regex: 'eng', $options: 'i' },
        }));
        expect(res.body.data[0]).toMatchObject({ name: 'Engineer', memberCount: 3, pendingInvitationCount: 0 });
        expect(res.body.data[1]).toMatchObject({ name: 'Designer', memberCount: 0, pendingInvitationCount: 1 });
    });

    it('rejects an invalid status filter', async () => {
        const res = await request(admin).get('/designations?status=bogus');
        expect(res.status).toBe(422);
    });

    it('forbids non-admins from creating, editing or deleting', async () => {
        const id = new Types.ObjectId();
        expect((await request(employee).post('/designations').send({ name: 'X' })).status).toBe(403);
        expect((await request(employee).put(`/designations/${id}`).send({ name: 'X' })).status).toBe(403);
        expect((await request(employee).patch(`/designations/${id}/status`).send({ isActive: false })).status).toBe(403);
        expect((await request(employee).delete(`/designations/${id}`)).status).toBe(403);
    });

    it('creates a designation scoped to the admin company', async () => {
        vi.spyOn(Designation, 'exists').mockResolvedValue(null);
        const createSpy = vi.spyOn(Designation, 'create').mockImplementation(async (data: any) => fakeDoc(data));

        const res = await request(admin).post('/designations').send({ name: '  QA Lead ', description: 'Quality' });

        expect(res.status).toBe(201);
        expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({ companyId, name: 'QA Lead', description: 'Quality' }));
        expect(res.body.data).toMatchObject({ name: 'QA Lead', memberCount: 0, pendingInvitationCount: 0 });
    });

    it('rejects a duplicate name regardless of letter case', async () => {
        const existsSpy = vi.spyOn(Designation, 'exists').mockResolvedValue({ _id: new Types.ObjectId() } as any);

        const res = await request(admin).post('/designations').send({ name: 'qa lead' });

        expect(res.status).toBe(409);
        expect(existsSpy).toHaveBeenCalledWith(expect.objectContaining({
            companyId,
            name: { $regex: '^qa lead$', $options: 'i' },
        }));
    });

    it('validates the create body', async () => {
        const res = await request(admin).post('/designations').send({ name: '' });
        expect(res.status).toBe(422);
    });

    it('updates name, description and status', async () => {
        const doc = fakeDoc({ name: 'Engineer', description: 'old' });
        vi.spyOn(Designation, 'findOne').mockResolvedValue(doc);
        vi.spyOn(Designation, 'exists').mockResolvedValue(null);

        const res = await request(admin)
            .put(`/designations/${doc._id}`)
            .send({ name: 'Senior Engineer', description: 'new', isActive: false });

        expect(res.status).toBe(200);
        expect(doc.save).toHaveBeenCalled();
        expect(res.body.data).toMatchObject({ name: 'Senior Engineer', description: 'new', isActive: false });
    });

    it('rejects renaming to a name another designation already uses', async () => {
        const doc = fakeDoc({ name: 'Engineer' });
        vi.spyOn(Designation, 'findOne').mockResolvedValue(doc);
        vi.spyOn(Designation, 'exists').mockResolvedValue({ _id: new Types.ObjectId() } as any);

        const res = await request(admin).put(`/designations/${doc._id}`).send({ name: 'Designer' });

        expect(res.status).toBe(409);
        expect(doc.save).not.toHaveBeenCalled();
    });

    it('toggles status via PATCH', async () => {
        const doc = fakeDoc({ name: 'Engineer' });
        vi.spyOn(Designation, 'findOne').mockResolvedValue(doc);

        const res = await request(admin).patch(`/designations/${doc._id}/status`).send({ isActive: false });

        expect(res.status).toBe(200);
        expect(res.body.message).toBe('Designation deactivated successfully');
        expect(doc.isActive).toBe(false);
    });

    it('returns 404 for a malformed or foreign id instead of crashing', async () => {
        expect((await request(admin).get('/designations/not-an-id')).status).toBe(404);
        expect((await request(admin).put('/designations/not-an-id').send({ name: 'X' })).status).toBe(404);

        vi.spyOn(Designation, 'findOne').mockReturnValue(leanOf(null));
        expect((await request(admin).get(`/designations/${new Types.ObjectId()}`)).status).toBe(404);
    });

    it('blocks deleting a designation that members or invites still use', async () => {
        const doc = fakeDoc({ name: 'Engineer' });
        vi.spyOn(Designation, 'findOne').mockResolvedValue(doc);
        const deleteSpy = vi.spyOn(Designation, 'deleteOne');
        mockUsage([{ _id: doc._id, count: 2 }], [{ _id: doc._id, count: 1 }]);

        const res = await request(admin).delete(`/designations/${doc._id}`);

        expect(res.status).toBe(409);
        expect(res.body.errors).toEqual({ memberCount: 2, pendingInvitationCount: 1 });
        expect(deleteSpy).not.toHaveBeenCalled();
    });

    it('deletes an unused designation', async () => {
        const doc = fakeDoc({ name: 'Intern' });
        vi.spyOn(Designation, 'findOne').mockResolvedValue(doc);
        const deleteSpy = vi.spyOn(Designation, 'deleteOne').mockResolvedValue({ deletedCount: 1 } as any);

        const res = await request(admin).delete(`/designations/${doc._id}`);

        expect(res.status).toBe(200);
        expect(deleteSpy).toHaveBeenCalledWith({ _id: doc._id, companyId });
    });
});

describe('Teams → Roles tab service (shares the same logic)', () => {
    it('counts role usage by CompanyMember.roleId and blocks deleting an assigned role', async () => {
        const doc = fakeDoc({ name: 'Manager' });
        vi.spyOn(CompanyRole, 'findOne').mockResolvedValue(doc);
        const memberAgg = vi.spyOn(CompanyMember, 'aggregate').mockResolvedValue([{ _id: doc._id, count: 4 }] as any);

        await expect(CompanyRoleService.delete(String(doc._id), String(companyId))).rejects.toMatchObject({ statusCode: 409 });
        expect(JSON.stringify(memberAgg.mock.calls[0][0])).toContain('"roleId"');
    });
});
