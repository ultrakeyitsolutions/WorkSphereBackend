import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import { Types } from 'mongoose';
import { app } from '../src/app';
import { User } from '../src/modules/users/user.model';
import { Company } from '../src/modules/super-admin/companies/company.model';
import { CompanyProfileService } from '../src/modules/companyadmin/profile/company-profile.service';
import { generateAccessToken } from '../src/utils/tokens';
import { CompanyMember } from '../src/modules/companyadmin/invitations/company-member.model';
import { mockCompanyMembers } from './helpers/membership-mocks';

vi.mock('../src/modules/audit-logs/audit-log.model', () => ({
    AuditLog: { create: vi.fn().mockResolvedValue({}) },
}));

const companyId = new Types.ObjectId().toString();
const userId = new Types.ObjectId().toString();

function asRole(role: string) {
    vi.spyOn(User, 'findById').mockReturnValue({
        populate: vi.fn().mockResolvedValue({
            _id: new Types.ObjectId(userId),
            email: 'person@acme.test',
            isActive: true,
            status: 'ACTIVE',
            companyId: new Types.ObjectId(companyId),
            role: { name: role },
        }),
    } as any);
    mockCompanyMembers(CompanyMember);
    return generateAccessToken({ userId, email: 'person@acme.test', role, companyId });
}

describe('Company profile — only company admins can change it', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        vi.spyOn(Company, 'findById').mockResolvedValue({
            _id: new Types.ObjectId(companyId),
            isActive: true,
            status: 'ACTIVE',
        } as any);
    });

    it('employee gets 403 on PATCH /api/v1/company/profile and the service is never called', async () => {
        const update = vi.spyOn(CompanyProfileService, 'updateProfile').mockResolvedValue({} as any);
        const token = asRole('EMPLOYEE');

        const res = await request(app)
            .patch('/api/v1/company/profile')
            .set('Authorization', `Bearer ${token}`)
            .send({ name: 'Hijacked Inc' });

        expect(res.status).toBe(403);
        expect(update).not.toHaveBeenCalled();
    });

    it('employee gets 403 on POST /api/v1/company/profile/upgrade-request', async () => {
        const create = vi.spyOn(CompanyProfileService, 'createUpgradeRequest').mockResolvedValue({} as any);
        const token = asRole('EMPLOYEE');

        const res = await request(app)
            .post('/api/v1/company/profile/upgrade-request')
            .set('Authorization', `Bearer ${token}`)
            .send({ targetPlanId: new Types.ObjectId().toString() });

        expect(res.status).toBe(403);
        expect(create).not.toHaveBeenCalled();
    });

    it('company admin can PATCH the profile', async () => {
        const update = vi.spyOn(CompanyProfileService, 'updateProfile').mockResolvedValue({ name: 'Acme' } as any);
        const token = asRole('COMPANY_ADMIN');

        const res = await request(app)
            .patch('/api/v1/company/profile')
            .set('Authorization', `Bearer ${token}`)
            .send({ name: 'Acme' });

        expect(res.status).toBe(200);
        expect(update).toHaveBeenCalledTimes(1);
    });

    it('operator keys in the body never reach the service', async () => {
        const update = vi.spyOn(CompanyProfileService, 'updateProfile').mockResolvedValue({} as any);
        const token = asRole('COMPANY_ADMIN');

        await request(app)
            .patch('/api/v1/company/profile')
            .set('Authorization', `Bearer ${token}`)
            .send({ name: 'Acme', companyEmail: { $ne: null }, $where: '1' });

        const body = update.mock.calls[0][1] as any;
        expect(body.$where).toBeUndefined();
        expect(body.companyEmail).toEqual({});
        expect(body.name).toBe('Acme');
    });
});
