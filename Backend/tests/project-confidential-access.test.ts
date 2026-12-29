import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Types } from 'mongoose';

const COMPANY = new Types.ObjectId().toString();
const PROJECT = new Types.ObjectId().toString();
const USER = new Types.ObjectId().toString();

const s = vi.hoisted(() => ({
    role: 'User',
    perms: [] as string[],
    direct: { inCharge: false, member: false, client: false },
    confidential: false,
    visibleToAll: false,
    teamLinked: false,
}));

const q = (value: any) => ({ select: () => ({ lean: async () => value }), lean: async () => value });

vi.mock('../src/modules/companyadmin/projects/project.model', () => ({
    Project: { findOne: vi.fn(() => q({ _id: PROJECT, createdById: new Types.ObjectId() })) },
    ProjectInCharge: { exists: vi.fn(async () => s.direct.inCharge) },
    ProjectTeamMember: { exists: vi.fn(async () => s.direct.member) },
    ProjectClient: { exists: vi.fn(async () => s.direct.client) },
    ProjectSettings: { findOne: vi.fn(() => q({ isConfidential: s.confidential, isVisibleToAll: s.visibleToAll })) },
}));
vi.mock('../src/modules/teams/team.model', () => ({ Team: { exists: vi.fn(async () => s.teamLinked) } }));
vi.mock('../src/modules/teams/team.model.js', () => ({ Team: { exists: vi.fn(async () => s.teamLinked) } }));
// A member of COMPANY, as a real account is: id, home company and role.
vi.mock('../src/modules/users/user.service', () => ({
    UserService: { findById: vi.fn(async () => ({ _id: USER, companyId: COMPANY, role: { name: s.role } })) },
}));
vi.mock('../src/modules/permissions/effective-permissions', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../src/modules/permissions/effective-permissions')>()),
    computeEffectivePermissions: vi.fn(() => ({ effectivePermissions: s.perms })),
}));
vi.mock('../src/modules/companyadmin/invitations/company-member.model', () => ({
    CompanyMember: { findOne: vi.fn(async () => ({ status: 'ACTIVE', memberType: 'EMPLOYEE' })) },
}));

import { ProjectService } from '../src/modules/companyadmin/projects/project.service';

describe('ProjectService.canAccessProject — confidential projects', () => {
    beforeEach(() => {
        s.role = 'User';
        s.perms = [];
        s.direct = { inCharge: false, member: false, client: false };
        s.confidential = false;
        s.visibleToAll = false;
        s.teamLinked = false;
    });

    it('company admins always have access', async () => {
        s.role = 'COMPANY_ADMIN';
        s.confidential = true;
        expect(await ProjectService.canAccessProject(COMPANY, USER, PROJECT)).toBe(true);
    });

    it('direct members keep access to a confidential project', async () => {
        s.confidential = true;
        s.direct.member = true;
        expect(await ProjectService.canAccessProject(COMPANY, USER, PROJECT)).toBe(true);
    });

    it('PROJECT_READ alone opens no project (it only unlocks the Projects module)', async () => {
        s.perms = ['PROJECT_READ'];
        expect(await ProjectService.canAccessProject(COMPANY, USER, PROJECT)).toBe(false);
        s.confidential = true;
        expect(await ProjectService.canAccessProject(COMPANY, USER, PROJECT)).toBe(false);
    });

    it('PROJECT_READ plus membership keeps access, confidential or not', async () => {
        s.perms = ['PROJECT_READ'];
        s.direct.inCharge = true;
        expect(await ProjectService.canAccessProject(COMPANY, USER, PROJECT)).toBe(true);
        s.confidential = true;
        expect(await ProjectService.canAccessProject(COMPANY, USER, PROJECT)).toBe(true);
    });

    it('a linked team no longer opens a confidential project', async () => {
        s.teamLinked = true;
        expect(await ProjectService.canAccessProject(COMPANY, USER, PROJECT)).toBe(true);
        s.confidential = true;
        expect(await ProjectService.canAccessProject(COMPANY, USER, PROJECT)).toBe(false);
    });

    it('"visible to all" opens a project to everyone, unless it is confidential', async () => {
        s.visibleToAll = true;
        expect(await ProjectService.canAccessProject(COMPANY, USER, PROJECT)).toBe(true);
        s.confidential = true;
        expect(await ProjectService.canAccessProject(COMPANY, USER, PROJECT)).toBe(false);
    });

    it('rejects malformed ids without querying', async () => {
        expect(await ProjectService.canAccessProject(COMPANY, USER, 'not-an-id')).toBe(false);
    });
});
