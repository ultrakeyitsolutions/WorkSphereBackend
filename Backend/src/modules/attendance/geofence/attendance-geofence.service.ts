import { Types } from 'mongoose';
import { AppError } from '../../../utils/AppError';
import CompanyMember from '../../companyadmin/invitations/company-member.model';
import { Department } from '../../organization/department.model';
import { DepartmentMembership } from '../../organization/department-membership.model';
import { Team } from '../../teams/team.model';
import { TeamMembership } from '../../teams/organization/team-membership.model';
import {
    AttendanceGeofenceSettings,
    AttendanceLocation,
    GEOFENCE_DEFAULT_MAX_ACCURACY_METERS,
    GEOFENCE_MAX_LOCATIONS_PER_COMPANY,
    IAttendanceLocation,
    AttendanceLocationScope,
} from './attendance-location.model';
import { GeofenceCircle, haversineDistanceMeters, isValidPoint, matchGeofence } from './geo.utils';

// ─── User-facing messages (shared by web and mobile through `code`) ──────────

export const GEOFENCE_MESSAGES = {
    OUTSIDE: 'You are outside the authorized attendance location.',
    LOCATION_REQUIRED: 'Please enable location access to mark your attendance.',
    INACCURATE: 'Your location could not be determined accurately. Please move to an open area and try again.',
    /** Same situation, with the numbers, so the person (and their admin) can see what is wrong. */
    inaccurateDetail: (accuracyMeters: number, maxAccuracyMeters: number) =>
        `Your location is only accurate to about ${accuracyMeters} m, but ${maxAccuracyMeters} m or better is needed. ` +
        'Move near a window or to an open area and try again.',
    NO_LOCATION_ASSIGNED:
        'No authorized attendance location is assigned to you. Please contact your administrator.',
} as const;

export const GEOFENCE_ERROR_CODES = {
    OUTSIDE: 'GEOFENCE_OUTSIDE',
    LOCATION_REQUIRED: 'GEOFENCE_LOCATION_REQUIRED',
    INACCURATE: 'GEOFENCE_GPS_INACCURATE',
    NO_LOCATION_ASSIGNED: 'GEOFENCE_NO_LOCATION_ASSIGNED',
} as const;

// ─── Types ───────────────────────────────────────────────────────────────────

export interface GeofenceSettingsView {
    enabled: boolean;
    maxAccuracyMeters: number;
    activeLocationCount: number;
    totalLocationCount: number;
    updatedAt: Date | null;
}

export interface UpdateGeofenceSettingsDto {
    enabled?: boolean;
    maxAccuracyMeters?: number;
}

export interface LocationAssignmentDto {
    scope: AttendanceLocationScope;
    departmentIds?: string[];
    teamIds?: string[];
    employeeIds?: string[];
}

export interface CreateLocationDto {
    name: string;
    address?: string;
    latitude: number;
    longitude: number;
    radiusMeters: number;
    isActive?: boolean;
    assignment?: LocationAssignmentDto;
}

export type UpdateLocationDto = Partial<CreateLocationDto>;

export interface PunchLocationInput {
    latitude?: unknown;
    longitude?: unknown;
    accuracy?: unknown;
    address?: unknown;
}

/** What gets stored on the CHECK_IN / CHECK_OUT event when geofencing judged the punch. */
export interface GeofenceVerdict {
    locationId: string;
    locationName: string;
    distanceMeters: number;
    radiusMeters: number;
    accuracyMeters: number | null;
}

export interface GeofencePunchResult {
    verdict: GeofenceVerdict;
    /** Sanitized coordinates to persist on the attendance event. */
    location: { latitude: number; longitude: number; accuracy?: number; address?: string };
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

const oid = (id: string | Types.ObjectId): Types.ObjectId =>
    id instanceof Types.ObjectId ? id : new Types.ObjectId(id);

const uniqueIds = (ids: string[] | undefined): string[] =>
    Array.from(new Set((ids || []).map((id) => String(id))));

const assertObjectId = (id: string, label: string): void => {
    if (!Types.ObjectId.isValid(id)) throw AppError.badRequest(`${label} is invalid.`);
};

const geofenceError = (
    status: number,
    message: string,
    code: string,
    details: Record<string, unknown> = {}
): AppError => new AppError(message, status, { code, ...details });

// ─── Service ─────────────────────────────────────────────────────────────────

export class AttendanceGeofenceService {
    // ── Settings ─────────────────────────────────────────────────────────────

    static async getSettings(companyId: string): Promise<GeofenceSettingsView> {
        const companyObjId = oid(companyId);
        const [settings, activeLocationCount, totalLocationCount] = await Promise.all([
            AttendanceGeofenceSettings.findOne({ companyId: companyObjId }).lean(),
            AttendanceLocation.countDocuments({ companyId: companyObjId, isActive: true }),
            AttendanceLocation.countDocuments({ companyId: companyObjId }),
        ]);
        return {
            enabled: !!settings?.enabled,
            maxAccuracyMeters: settings?.maxAccuracyMeters ?? GEOFENCE_DEFAULT_MAX_ACCURACY_METERS,
            activeLocationCount,
            totalLocationCount,
            updatedAt: (settings as any)?.updatedAt ?? null,
        };
    }

    static async updateSettings(
        companyId: string,
        actorId: string,
        dto: UpdateGeofenceSettingsDto
    ): Promise<GeofenceSettingsView> {
        const companyObjId = oid(companyId);

        if (dto.enabled === true) {
            const active = await AttendanceLocation.countDocuments({ companyId: companyObjId, isActive: true });
            if (active === 0) {
                throw AppError.unprocessable(
                    'Add at least one active location before turning on location-based attendance.'
                );
            }
        }

        const $set: Record<string, unknown> = { updatedBy: oid(actorId) };
        if (typeof dto.enabled === 'boolean') $set.enabled = dto.enabled;
        if (typeof dto.maxAccuracyMeters === 'number') $set.maxAccuracyMeters = dto.maxAccuracyMeters;

        await AttendanceGeofenceSettings.updateOne(
            { companyId: companyObjId },
            { $set, $setOnInsert: { companyId: companyObjId } },
            { upsert: true, runValidators: true }
        );
        return this.getSettings(companyId);
    }

    /** Employee-facing: tells the client whether to capture GPS before a punch. No coordinates exposed. */
    static async getPunchConfig(companyId: string): Promise<{ enabled: boolean; maxAccuracyMeters: number }> {
        const settings = await AttendanceGeofenceSettings.findOne({ companyId: oid(companyId) }).lean();
        return {
            enabled: !!settings?.enabled,
            maxAccuracyMeters: settings?.maxAccuracyMeters ?? GEOFENCE_DEFAULT_MAX_ACCURACY_METERS,
        };
    }

    // ── Locations ────────────────────────────────────────────────────────────

    static async listLocations(companyId: string) {
        const locations = await AttendanceLocation.find({ companyId: oid(companyId) })
            .sort({ isActive: -1, name: 1 })
            .lean();
        return locations;
    }

    static async getLocation(companyId: string, locationId: string) {
        assertObjectId(locationId, 'Location');
        const location = await AttendanceLocation.findOne({ _id: oid(locationId), companyId: oid(companyId) }).lean();
        if (!location) throw AppError.notFound('Location not found.');
        return location;
    }

    static async createLocation(companyId: string, actorId: string, dto: CreateLocationDto) {
        const companyObjId = oid(companyId);
        const count = await AttendanceLocation.countDocuments({ companyId: companyObjId });
        if (count >= GEOFENCE_MAX_LOCATIONS_PER_COMPANY) {
            throw AppError.unprocessable(
                `A company can have at most ${GEOFENCE_MAX_LOCATIONS_PER_COMPANY} attendance locations.`
            );
        }

        const assignment = await this.normalizeAssignment(companyId, dto.assignment);
        const created = await AttendanceLocation.create({
            companyId: companyObjId,
            name: dto.name.trim(),
            address: dto.address?.trim() || '',
            latitude: dto.latitude,
            longitude: dto.longitude,
            radiusMeters: Math.round(dto.radiusMeters),
            isActive: dto.isActive ?? true,
            assignment,
            createdBy: oid(actorId),
            updatedBy: oid(actorId),
        });
        return created.toObject();
    }

    static async updateLocation(companyId: string, actorId: string, locationId: string, dto: UpdateLocationDto) {
        assertObjectId(locationId, 'Location');
        const location = await AttendanceLocation.findOne({ _id: oid(locationId), companyId: oid(companyId) });
        if (!location) throw AppError.notFound('Location not found.');

        if (dto.isActive === false && location.isActive) {
            await this.assertNotLastActiveWhileEnabled(companyId, locationId, 'deactivate');
        }

        if (dto.name !== undefined) location.name = dto.name.trim();
        if (dto.address !== undefined) location.address = dto.address.trim();
        if (dto.latitude !== undefined) location.latitude = dto.latitude;
        if (dto.longitude !== undefined) location.longitude = dto.longitude;
        if (dto.radiusMeters !== undefined) location.radiusMeters = Math.round(dto.radiusMeters);
        if (dto.isActive !== undefined) location.isActive = dto.isActive;
        if (dto.assignment !== undefined) {
            location.assignment = (await this.normalizeAssignment(companyId, dto.assignment)) as any;
        }
        location.updatedBy = oid(actorId);
        await location.save();
        return location.toObject();
    }

    static async setLocationActive(companyId: string, actorId: string, locationId: string, isActive: boolean) {
        return this.updateLocation(companyId, actorId, locationId, { isActive });
    }

    static async deleteLocation(companyId: string, locationId: string): Promise<{ deleted: true }> {
        assertObjectId(locationId, 'Location');
        const location = await AttendanceLocation.findOne({ _id: oid(locationId), companyId: oid(companyId) }).lean();
        if (!location) throw AppError.notFound('Location not found.');
        if (location.isActive) {
            await this.assertNotLastActiveWhileEnabled(companyId, locationId, 'delete');
        }
        await AttendanceLocation.deleteOne({ _id: location._id, companyId: oid(companyId) });
        return { deleted: true };
    }

    /** Pickers for the assignment form: the company's departments, teams and active employees. */
    static async getAssignmentOptions(companyId: string) {
        const companyObjId = oid(companyId);
        const [departments, teams, members] = await Promise.all([
            Department.find({ companyId: companyObjId, status: { $ne: 'ARCHIVED' } })
                .select('_id name parentDepartmentId status')
                .sort({ name: 1 })
                .lean(),
            Team.find({ companyId: companyObjId, isArchived: { $ne: true } })
                .select('_id name isActive')
                .sort({ name: 1 })
                .lean(),
            CompanyMember.find({ companyId: companyObjId, status: 'ACTIVE' })
                .select('userId')
                .populate('userId', 'name email')
                .lean(),
        ]);

        const employees = (members as any[])
            .filter((m) => m.userId && typeof m.userId === 'object')
            .map((m) => {
                const u = m.userId;
                const name = u.name || u.email || 'Employee';
                return { _id: String(u._id), name, email: u.email || '' };
            })
            .sort((a, b) => a.name.localeCompare(b.name));

        return {
            departments: departments.map((d: any) => ({
                _id: String(d._id),
                name: d.name,
                parentDepartmentId: d.parentDepartmentId ? String(d.parentDepartmentId) : null,
                status: d.status,
            })),
            teams: teams.map((t: any) => ({ _id: String(t._id), name: t.name, isActive: t.isActive !== false })),
            employees,
        };
    }

    // ── Resolution ───────────────────────────────────────────────────────────

    /**
     * Active locations that apply to an employee: those assigned to everyone, plus those assigned
     * to one of their departments (including parent departments), teams, or to them directly.
     */
    static async resolveLocationsForEmployee(
        companyId: string,
        employeeId: string
    ): Promise<Array<Pick<IAttendanceLocation, 'name' | 'latitude' | 'longitude' | 'radiusMeters' | 'assignment'> & { _id: Types.ObjectId }>> {
        const companyObjId = oid(companyId);
        const locations = await AttendanceLocation.find({ companyId: companyObjId, isActive: true })
            .select('_id name latitude longitude radiusMeters assignment')
            .lean();
        if (locations.length === 0) return [];

        const selected = locations.filter((l) => l.assignment?.scope === 'SELECTED');
        if (selected.length === 0) return locations as any;

        const { departmentIds, teamIds } = await this.resolveEmployeeGroups(companyId, employeeId);
        const userId = String(employeeId);

        return locations.filter((l) => {
            const a = l.assignment;
            if (!a || a.scope !== 'SELECTED') return true;
            if ((a.employeeIds || []).some((id) => String(id) === userId)) return true;
            if ((a.departmentIds || []).some((id) => departmentIds.has(String(id)))) return true;
            if ((a.teamIds || []).some((id) => teamIds.has(String(id)))) return true;
            return false;
        }) as any;
    }

    /** The employee's department ids (with all ancestors) and team ids, from existing org data. */
    static async resolveEmployeeGroups(
        companyId: string,
        employeeId: string
    ): Promise<{ departmentIds: Set<string>; teamIds: Set<string> }> {
        const companyObjId = oid(companyId);
        const userObjId = oid(employeeId);

        const member = await CompanyMember.findOne({ companyId: companyObjId, userId: userObjId })
            .select('_id')
            .lean();

        const [memberships, teamsByRoster, teamMemberships] = await Promise.all([
            member
                ? DepartmentMembership.find({
                      companyId: companyObjId,
                      companyMemberId: member._id,
                      status: 'ACTIVE',
                  })
                      .select('departmentId')
                      .lean()
                : Promise.resolve([] as any[]),
            Team.find({
                companyId: companyObjId,
                isArchived: { $ne: true },
                $or: [{ leadId: userObjId }, { memberIds: userObjId }, { managerIds: userObjId }],
            })
                .select('_id')
                .lean(),
            TeamMembership.find({ companyId: companyObjId, userId: userObjId, status: 'ACTIVE' })
                .select('teamId')
                .lean(),
        ]);

        const teamIds = new Set<string>([
            ...teamsByRoster.map((t: any) => String(t._id)),
            ...teamMemberships.map((t: any) => String(t.teamId)),
        ]);

        const departmentIds = new Set<string>(memberships.map((m: any) => String(m.departmentId)));
        if (departmentIds.size > 0) {
            // A location assigned to a parent department also covers its sub-departments.
            const all = await Department.find({ companyId: companyObjId }).select('_id parentDepartmentId').lean();
            const parentOf = new Map<string, string | null>(
                all.map((d: any) => [String(d._id), d.parentDepartmentId ? String(d.parentDepartmentId) : null])
            );
            for (const start of Array.from(departmentIds)) {
                let parent = parentOf.get(start) ?? null;
                let guard = 0;
                while (parent && !departmentIds.has(parent) && guard++ < 100) {
                    departmentIds.add(parent);
                    parent = parentOf.get(parent) ?? null;
                }
            }
        }

        return { departmentIds, teamIds };
    }

    // ── Punch validation ─────────────────────────────────────────────────────

    /**
     * Validates a check-in / check-out location. Returns null when geofencing is off for the
     * company, so the existing attendance flow runs unchanged. Throws a coded AppError when the
     * punch must be refused. Never stores anything itself.
     */
    static async validatePunch(
        companyId: string,
        employeeId: string,
        input: PunchLocationInput | undefined | null
    ): Promise<GeofencePunchResult | null> {
        const settings = await AttendanceGeofenceSettings.findOne({ companyId: oid(companyId) }).lean();
        if (!settings?.enabled) return null;

        const point = input && typeof input === 'object'
            ? { latitude: Number(input.latitude), longitude: Number(input.longitude) }
            : null;
        if (!input || input.latitude == null || input.longitude == null || !isValidPoint(point)) {
            throw geofenceError(422, GEOFENCE_MESSAGES.LOCATION_REQUIRED, GEOFENCE_ERROR_CODES.LOCATION_REQUIRED);
        }

        const rawAccuracy = input.accuracy == null ? null : Number(input.accuracy);
        const accuracy = rawAccuracy != null && Number.isFinite(rawAccuracy) && rawAccuracy >= 0 ? rawAccuracy : null;
        const maxAccuracy = settings.maxAccuracyMeters ?? GEOFENCE_DEFAULT_MAX_ACCURACY_METERS;

        const locations = await this.resolveLocationsForEmployee(companyId, employeeId);
        if (locations.length === 0) {
            throw geofenceError(422, GEOFENCE_MESSAGES.NO_LOCATION_ASSIGNED, GEOFENCE_ERROR_CODES.NO_LOCATION_ASSIGNED);
        }

        const circles: GeofenceCircle[] = locations.map((l) => ({
            id: String(l._id),
            name: l.name,
            latitude: l.latitude,
            longitude: l.longitude,
            radiusMeters: l.radiusMeters,
        }));
        const match = matchGeofence(point, circles);

        // A reading is a circle of uncertainty: `accuracy` meters around the reported point.
        // - Precise enough (accuracy within the company limit): judge the reported point.
        // - Less precise: still allow when the WHOLE uncertainty circle is inside an office radius,
        //   refuse as outside when it cannot reach any office, and only otherwise ask for a retry.
        const precise = accuracy == null || accuracy <= maxAccuracy;
        const inaccurate = () => {
            const acc = Math.round(accuracy as number);
            return geofenceError(422, GEOFENCE_MESSAGES.inaccurateDetail(acc, maxAccuracy), GEOFENCE_ERROR_CODES.INACCURATE, {
                accuracyMeters: acc,
                maxAccuracyMeters: maxAccuracy,
            });
        };
        const outside = () =>
            geofenceError(422, GEOFENCE_MESSAGES.OUTSIDE, GEOFENCE_ERROR_CODES.OUTSIDE, {
                nearestLocationName: match.location?.name ?? null,
                distanceMeters: match.distanceMeters != null ? Math.round(match.distanceMeters) : null,
                radiusMeters: match.location?.radiusMeters ?? null,
            });

        if (!match.inside || !match.location || match.distanceMeters == null) {
            if (precise) throw outside();
            const couldBeInside = circles.some(
                (c) => haversineDistanceMeters(point, c) - (accuracy as number) <= c.radiusMeters
            );
            throw couldBeInside ? inaccurate() : outside();
        }
        if (!precise && match.distanceMeters + (accuracy as number) > match.location.radiusMeters) {
            throw inaccurate();
        }

        const address = typeof input.address === 'string' ? input.address.slice(0, 300) : undefined;
        return {
            verdict: {
                locationId: match.location.id,
                locationName: match.location.name,
                distanceMeters: match.distanceMeters,
                radiusMeters: match.location.radiusMeters,
                accuracyMeters: accuracy,
            },
            location: {
                latitude: point.latitude,
                longitude: point.longitude,
                ...(accuracy != null ? { accuracy } : {}),
                ...(address ? { address } : {}),
            },
        };
    }

    // ── Internals ────────────────────────────────────────────────────────────

    private static async assertNotLastActiveWhileEnabled(
        companyId: string,
        locationId: string,
        action: 'deactivate' | 'delete'
    ): Promise<void> {
        const companyObjId = oid(companyId);
        const settings = await AttendanceGeofenceSettings.findOne({ companyId: companyObjId }).lean();
        if (!settings?.enabled) return;
        const otherActive = await AttendanceLocation.countDocuments({
            companyId: companyObjId,
            isActive: true,
            _id: { $ne: oid(locationId) },
        });
        if (otherActive === 0) {
            throw AppError.conflict(
                `This is the last active location. Turn off location-based attendance before you ${action} it.`
            );
        }
    }

    /** Checks every assigned department, team and employee belongs to this company. */
    private static async normalizeAssignment(companyId: string, dto: LocationAssignmentDto | undefined) {
        if (!dto || dto.scope === 'ALL') {
            return { scope: 'ALL' as const, departmentIds: [], teamIds: [], employeeIds: [] };
        }

        const departmentIds = uniqueIds(dto.departmentIds);
        const teamIds = uniqueIds(dto.teamIds);
        const employeeIds = uniqueIds(dto.employeeIds);
        [...departmentIds, ...teamIds, ...employeeIds].forEach((id) => assertObjectId(id, 'Assignment'));

        if (departmentIds.length + teamIds.length + employeeIds.length === 0) {
            throw AppError.unprocessable('Select at least one department, team or employee for this location.');
        }

        const companyObjId = oid(companyId);
        const [deptCount, teamCount, memberCount] = await Promise.all([
            departmentIds.length
                ? Department.countDocuments({ companyId: companyObjId, _id: { $in: departmentIds.map(oid) } })
                : Promise.resolve(0),
            teamIds.length
                ? Team.countDocuments({ companyId: companyObjId, _id: { $in: teamIds.map(oid) } })
                : Promise.resolve(0),
            employeeIds.length
                ? CompanyMember.countDocuments({ companyId: companyObjId, userId: { $in: employeeIds.map(oid) } })
                : Promise.resolve(0),
        ]);
        if (deptCount !== departmentIds.length) throw AppError.unprocessable('One or more departments were not found.');
        if (teamCount !== teamIds.length) throw AppError.unprocessable('One or more teams were not found.');
        if (memberCount !== employeeIds.length) throw AppError.unprocessable('One or more employees were not found.');

        return {
            scope: 'SELECTED' as const,
            departmentIds: departmentIds.map(oid),
            teamIds: teamIds.map(oid),
            employeeIds: employeeIds.map(oid),
        };
    }
}
