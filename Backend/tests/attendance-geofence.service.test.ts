import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';

// Never read the developer's .env, never touch a database: every model is mocked.
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

/** A chainable stand-in for a Mongoose query that resolves to `value` on lean(). */
const query = (value: unknown) => {
    const q: any = {};
    q.select = () => q;
    q.sort = () => q;
    q.populate = () => q;
    q.lean = () => Promise.resolve(value);
    return q;
};

const m = vi.hoisted(() => ({
    settingsFindOne: vi.fn(),
    settingsUpdateOne: vi.fn(),
    locationFind: vi.fn(),
    locationFindOne: vi.fn(),
    locationCount: vi.fn(),
    locationCreate: vi.fn(),
    locationDeleteOne: vi.fn(),
    memberFindOne: vi.fn(),
    memberCount: vi.fn(),
    deptFind: vi.fn(),
    deptCount: vi.fn(),
    deptMembershipFind: vi.fn(),
    teamFind: vi.fn(),
    teamCount: vi.fn(),
    teamMembershipFind: vi.fn(),
}));

vi.mock('../src/modules/attendance/geofence/attendance-location.model', () => ({
    GEOFENCE_DEFAULT_MAX_ACCURACY_METERS: 100,
    GEOFENCE_MAX_LOCATIONS_PER_COMPANY: 200,
    AttendanceGeofenceSettings: { findOne: m.settingsFindOne, updateOne: m.settingsUpdateOne },
    AttendanceLocation: {
        find: m.locationFind,
        findOne: m.locationFindOne,
        countDocuments: m.locationCount,
        create: m.locationCreate,
        deleteOne: m.locationDeleteOne,
    },
}));
vi.mock('../src/modules/companyadmin/invitations/company-member.model', () => ({
    default: { findOne: m.memberFindOne, countDocuments: m.memberCount },
}));
vi.mock('../src/modules/organization/department.model', () => ({
    Department: { find: m.deptFind, countDocuments: m.deptCount },
}));
vi.mock('../src/modules/organization/department-membership.model', () => ({
    DepartmentMembership: { find: m.deptMembershipFind },
}));
vi.mock('../src/modules/teams/team.model', () => ({
    Team: { find: m.teamFind, countDocuments: m.teamCount },
}));
vi.mock('../src/modules/teams/organization/team-membership.model', () => ({
    TeamMembership: { find: m.teamMembershipFind },
}));

import {
    AttendanceGeofenceService,
    GEOFENCE_ERROR_CODES,
    GEOFENCE_MESSAGES,
} from '../src/modules/attendance/geofence/attendance-geofence.service';

const id = () => new Types.ObjectId();
const companyId = id().toString();
const userId = id().toString();

const HQ = { latitude: 17.385, longitude: 78.4867 };
const location = (over: Record<string, unknown> = {}) => ({
    _id: id(),
    name: 'HQ',
    latitude: HQ.latitude,
    longitude: HQ.longitude,
    radiusMeters: 100,
    assignment: { scope: 'ALL', departmentIds: [], teamIds: [], employeeIds: [] },
    ...over,
});

const enable = (over: Record<string, unknown> = {}) =>
    m.settingsFindOne.mockReturnValue(query({ enabled: true, maxAccuracyMeters: 100, ...over }));

const noGroups = () => {
    m.memberFindOne.mockReturnValue(query({ _id: id() }));
    m.deptMembershipFind.mockReturnValue(query([]));
    m.teamFind.mockReturnValue(query([]));
    m.teamMembershipFind.mockReturnValue(query([]));
    m.deptFind.mockReturnValue(query([]));
};

/** Captures the AppError a promise rejects with. */
const rejection = async (p: Promise<unknown>): Promise<any> => {
    try {
        await p;
    } catch (e) {
        return e;
    }
    throw new Error('expected a rejection');
};

beforeEach(() => {
    vi.clearAllMocks();
    noGroups();
});

describe('validatePunch: geofencing off', () => {
    it('returns null when the company never saved settings (existing behaviour unchanged)', async () => {
        m.settingsFindOne.mockReturnValue(query(null));
        await expect(AttendanceGeofenceService.validatePunch(companyId, userId, undefined)).resolves.toBeNull();
        expect(m.locationFind).not.toHaveBeenCalled();
    });

    it('returns null when disabled, even with a far-away location', async () => {
        m.settingsFindOne.mockReturnValue(query({ enabled: false }));
        await expect(
            AttendanceGeofenceService.validatePunch(companyId, userId, { latitude: 0, longitude: 0 })
        ).resolves.toBeNull();
    });
});

describe('validatePunch: geofencing on', () => {
    beforeEach(() => enable());

    it.each([[undefined], [null], [{}], [{ latitude: 17.3 }], [{ latitude: 'abc', longitude: 'def' }], [{ latitude: 95, longitude: 0 }]])(
        'asks for location access when the location is missing or invalid (%j)',
        async (input) => {
            const err = await rejection(AttendanceGeofenceService.validatePunch(companyId, userId, input as any));
            expect(err.statusCode).toBe(422);
            expect(err.message).toBe(GEOFENCE_MESSAGES.LOCATION_REQUIRED);
            expect(err.errors.code).toBe(GEOFENCE_ERROR_CODES.LOCATION_REQUIRED);
        }
    );

    it('asks to retry when GPS accuracy is worse than the company limit', async () => {
        m.locationFind.mockReturnValue(query([location()]));
        const err = await rejection(
            AttendanceGeofenceService.validatePunch(companyId, userId, { ...HQ, accuracy: 250 })
        );
        expect(err.statusCode).toBe(422);
        expect(err.errors.code).toBe(GEOFENCE_ERROR_CODES.INACCURATE);
        expect(err.errors.maxAccuracyMeters).toBe(100);
    });

    it('explains the numbers when a poor reading could be inside or outside', async () => {
        m.locationFind.mockReturnValue(query([location()]));
        const err = await rejection(
            AttendanceGeofenceService.validatePunch(companyId, userId, { ...HQ, accuracy: 250 })
        );
        expect(err.message).toContain('about 250 m');
        expect(err.message).toContain('100 m or better');
    });

    it('allows a poor reading when its whole uncertainty circle is inside the radius', async () => {
        m.locationFind.mockReturnValue(query([location({ radiusMeters: 1000 })]));
        const result = await AttendanceGeofenceService.validatePunch(companyId, userId, { ...HQ, accuracy: 400 });
        expect(result!.verdict.accuracyMeters).toBe(400);
    });

    it('refuses a poor reading as outside when it cannot reach any office', async () => {
        m.locationFind.mockReturnValue(query([location()]));
        const err = await rejection(
            AttendanceGeofenceService.validatePunch(companyId, userId, {
                latitude: HQ.latitude + 0.1, // ~11 km away
                longitude: HQ.longitude,
                accuracy: 500,
            })
        );
        expect(err.errors.code).toBe(GEOFENCE_ERROR_CODES.OUTSIDE);
    });

    it('refuses when no active location applies to the employee', async () => {
        m.locationFind.mockReturnValue(query([]));
        const err = await rejection(AttendanceGeofenceService.validatePunch(companyId, userId, HQ));
        expect(err.errors.code).toBe(GEOFENCE_ERROR_CODES.NO_LOCATION_ASSIGNED);
    });

    it('refuses outside the radius with the exact message', async () => {
        m.locationFind.mockReturnValue(query([location()]));
        const err = await rejection(
            AttendanceGeofenceService.validatePunch(companyId, userId, { latitude: HQ.latitude + 0.01, longitude: HQ.longitude })
        );
        expect(err.statusCode).toBe(422);
        expect(err.message).toBe('You are outside the authorized attendance location.');
        expect(err.errors.code).toBe(GEOFENCE_ERROR_CODES.OUTSIDE);
        expect(err.errors.nearestLocationName).toBe('HQ');
        expect(err.errors.distanceMeters).toBeGreaterThan(1000);
    });

    it('allows inside the radius and returns a verdict plus sanitized coordinates', async () => {
        const loc = location();
        m.locationFind.mockReturnValue(query([loc]));
        const result = await AttendanceGeofenceService.validatePunch(companyId, userId, {
            latitude: String(HQ.latitude + 0.0003) as any,
            longitude: HQ.longitude,
            accuracy: 12,
            address: 'Lobby',
        });
        expect(result).not.toBeNull();
        expect(result!.verdict.locationId).toBe(String(loc._id));
        expect(result!.verdict.locationName).toBe('HQ');
        expect(result!.verdict.distanceMeters).toBeLessThan(100);
        expect(result!.verdict.accuracyMeters).toBe(12);
        expect(result!.location).toEqual({
            latitude: HQ.latitude + 0.0003,
            longitude: HQ.longitude,
            accuracy: 12,
            address: 'Lobby',
        });
    });

    it('accepts a fix without an accuracy value', async () => {
        m.locationFind.mockReturnValue(query([location()]));
        const result = await AttendanceGeofenceService.validatePunch(companyId, userId, HQ);
        expect(result!.verdict.accuracyMeters).toBeNull();
    });
});

describe('resolveLocationsForEmployee', () => {
    const deptId = id();
    const parentDeptId = id();
    const teamId = id();

    it('returns every active location when all are company-wide, without reading org data', async () => {
        m.locationFind.mockReturnValue(query([location(), location({ name: 'Branch' })]));
        const result = await AttendanceGeofenceService.resolveLocationsForEmployee(companyId, userId);
        expect(result).toHaveLength(2);
        expect(m.memberFindOne).not.toHaveBeenCalled();
    });

    it('matches by employee, department (including parent departments) and team', async () => {
        const toEmployee = location({ name: 'Employee', assignment: { scope: 'SELECTED', employeeIds: [new Types.ObjectId(userId)], departmentIds: [], teamIds: [] } });
        const toParentDept = location({ name: 'ParentDept', assignment: { scope: 'SELECTED', employeeIds: [], departmentIds: [parentDeptId], teamIds: [] } });
        const toTeam = location({ name: 'Team', assignment: { scope: 'SELECTED', employeeIds: [], departmentIds: [], teamIds: [teamId] } });
        const toOthers = location({ name: 'Others', assignment: { scope: 'SELECTED', employeeIds: [id()], departmentIds: [id()], teamIds: [id()] } });
        m.locationFind.mockReturnValue(query([toEmployee, toParentDept, toTeam, toOthers]));

        m.deptMembershipFind.mockReturnValue(query([{ departmentId: deptId }]));
        m.deptFind.mockReturnValue(
            query([
                { _id: deptId, parentDepartmentId: parentDeptId },
                { _id: parentDeptId, parentDepartmentId: null },
            ])
        );
        m.teamMembershipFind.mockReturnValue(query([{ teamId }]));

        const names = (await AttendanceGeofenceService.resolveLocationsForEmployee(companyId, userId)).map((l) => l.name);
        expect(names.sort()).toEqual(['Employee', 'ParentDept', 'Team']);
    });

    it('also picks up teams from the legacy team roster', async () => {
        const toTeam = location({ name: 'Team', assignment: { scope: 'SELECTED', employeeIds: [], departmentIds: [], teamIds: [teamId] } });
        m.locationFind.mockReturnValue(query([toTeam]));
        m.teamFind.mockReturnValue(query([{ _id: teamId }]));
        const result = await AttendanceGeofenceService.resolveLocationsForEmployee(companyId, userId);
        expect(result).toHaveLength(1);
    });

    it('survives a department cycle without looping forever', async () => {
        const a = id();
        const b = id();
        m.locationFind.mockReturnValue(query([location({ assignment: { scope: 'SELECTED', employeeIds: [], departmentIds: [b], teamIds: [] } })]));
        m.deptMembershipFind.mockReturnValue(query([{ departmentId: a }]));
        m.deptFind.mockReturnValue(query([{ _id: a, parentDepartmentId: b }, { _id: b, parentDepartmentId: a }]));
        const result = await AttendanceGeofenceService.resolveLocationsForEmployee(companyId, userId);
        expect(result).toHaveLength(1);
    });
});

describe('settings and location management', () => {
    it('refuses to turn on geofencing with no active location', async () => {
        m.locationCount.mockResolvedValue(0);
        const err = await rejection(AttendanceGeofenceService.updateSettings(companyId, userId, { enabled: true }));
        expect(err.statusCode).toBe(422);
        expect(m.settingsUpdateOne).not.toHaveBeenCalled();
    });

    it('turns geofencing on when an active location exists', async () => {
        m.locationCount.mockResolvedValue(1);
        m.settingsUpdateOne.mockResolvedValue({});
        m.settingsFindOne.mockReturnValue(query({ enabled: true, maxAccuracyMeters: 100 }));
        const view = await AttendanceGeofenceService.updateSettings(companyId, userId, { enabled: true });
        expect(view.enabled).toBe(true);
        expect(m.settingsUpdateOne).toHaveBeenCalledTimes(1);
    });

    it('refuses to delete the last active location while geofencing is on', async () => {
        m.locationFindOne.mockReturnValue(query({ _id: id(), isActive: true }));
        enable();
        m.locationCount.mockResolvedValue(0);
        const err = await rejection(AttendanceGeofenceService.deleteLocation(companyId, id().toString()));
        expect(err.statusCode).toBe(409);
        expect(m.locationDeleteOne).not.toHaveBeenCalled();
    });

    it('deletes a location when geofencing is off', async () => {
        m.locationFindOne.mockReturnValue(query({ _id: id(), isActive: true }));
        m.settingsFindOne.mockReturnValue(query({ enabled: false }));
        m.locationDeleteOne.mockResolvedValue({});
        await expect(AttendanceGeofenceService.deleteLocation(companyId, id().toString())).resolves.toEqual({ deleted: true });
    });

    it('returns 404 for a location of another company', async () => {
        m.locationFindOne.mockReturnValue(query(null));
        const err = await rejection(AttendanceGeofenceService.deleteLocation(companyId, id().toString()));
        expect(err.statusCode).toBe(404);
    });

    it('rejects assignments to departments outside the company', async () => {
        m.locationCount.mockResolvedValue(0);
        m.deptCount.mockResolvedValue(0);
        const err = await rejection(
            AttendanceGeofenceService.createLocation(companyId, userId, {
                name: 'HQ',
                ...HQ,
                radiusMeters: 100,
                assignment: { scope: 'SELECTED', departmentIds: [id().toString()] },
            })
        );
        expect(err.statusCode).toBe(422);
        expect(m.locationCreate).not.toHaveBeenCalled();
    });

    it('rejects a SELECTED assignment with nothing selected', async () => {
        m.locationCount.mockResolvedValue(0);
        const err = await rejection(
            AttendanceGeofenceService.createLocation(companyId, userId, {
                name: 'HQ',
                ...HQ,
                radiusMeters: 100,
                assignment: { scope: 'SELECTED' },
            })
        );
        expect(err.statusCode).toBe(422);
    });

    it('creates a company-wide location', async () => {
        m.locationCount.mockResolvedValue(0);
        m.locationCreate.mockImplementation(async (doc: any) => ({ toObject: () => doc }));
        const created: any = await AttendanceGeofenceService.createLocation(companyId, userId, {
            name: '  HQ  ',
            ...HQ,
            radiusMeters: 150.4,
        });
        expect(created.name).toBe('HQ');
        expect(created.radiusMeters).toBe(150);
        expect(created.assignment.scope).toBe('ALL');
        expect(String(created.companyId)).toBe(companyId);
    });
});
