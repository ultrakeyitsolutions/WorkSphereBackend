import { Schema, model, Document, Types } from 'mongoose';

/**
 * Location-based attendance (geofencing).
 *
 * - AttendanceGeofenceSettings: one document per company. When `enabled` is false (the default,
 *   and the state of every company that never saved settings) check-in/check-out behave exactly
 *   as before: no location is required and none is validated.
 * - AttendanceLocation: an authorized office location (a circle: center + radius in meters),
 *   assigned to everyone or to selected departments, teams and employees.
 *
 * Location is only ever read at check-in and check-out; nothing here tracks employees.
 */

export const ATTENDANCE_LOCATION_SCOPES = ['ALL', 'SELECTED'] as const;
export type AttendanceLocationScope = (typeof ATTENDANCE_LOCATION_SCOPES)[number];

export const GEOFENCE_MIN_RADIUS_METERS = 10;
export const GEOFENCE_MAX_RADIUS_METERS = 50_000;
export const GEOFENCE_DEFAULT_RADIUS_METERS = 100;
export const GEOFENCE_DEFAULT_MAX_ACCURACY_METERS = 100;
export const GEOFENCE_MAX_LOCATIONS_PER_COMPANY = 200;

// ─── Settings ────────────────────────────────────────────────────────────────

export interface IAttendanceGeofenceSettings {
    companyId: Types.ObjectId;
    enabled: boolean;
    /**
     * GPS fixes reporting a worse accuracy (larger radius of uncertainty) than this are rejected
     * with a retry prompt instead of being judged inside/outside.
     */
    maxAccuracyMeters: number;
    updatedBy?: Types.ObjectId | null;
    createdAt?: Date;
    updatedAt?: Date;
}

export interface IAttendanceGeofenceSettingsDocument extends IAttendanceGeofenceSettings, Document {}

const settingsSchema = new Schema<IAttendanceGeofenceSettingsDocument>(
    {
        companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true },
        enabled: { type: Boolean, default: false },
        maxAccuracyMeters: {
            type: Number,
            default: GEOFENCE_DEFAULT_MAX_ACCURACY_METERS,
            min: 5,
            max: 5000,
        },
        updatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    },
    { timestamps: true, collection: 'attendance_geofence_settings' }
);

settingsSchema.index({ companyId: 1 }, { unique: true, name: 'company_unique' });

export const AttendanceGeofenceSettings = model<IAttendanceGeofenceSettingsDocument>(
    'AttendanceGeofenceSettings',
    settingsSchema
);

// ─── Locations ───────────────────────────────────────────────────────────────

export interface IAttendanceLocationAssignment {
    scope: AttendanceLocationScope;
    departmentIds: Types.ObjectId[];
    teamIds: Types.ObjectId[];
    /** User ids (the same id attendance records use as employeeId). */
    employeeIds: Types.ObjectId[];
}

export interface IAttendanceLocation {
    companyId: Types.ObjectId;
    name: string;
    address?: string;
    latitude: number;
    longitude: number;
    radiusMeters: number;
    isActive: boolean;
    assignment: IAttendanceLocationAssignment;
    createdBy?: Types.ObjectId | null;
    updatedBy?: Types.ObjectId | null;
    createdAt?: Date;
    updatedAt?: Date;
}

export interface IAttendanceLocationDocument extends IAttendanceLocation, Document {}

const assignmentSchema = new Schema<IAttendanceLocationAssignment>(
    {
        scope: { type: String, enum: ATTENDANCE_LOCATION_SCOPES, default: 'ALL', required: true },
        departmentIds: [{ type: Schema.Types.ObjectId, ref: 'Department' }],
        teamIds: [{ type: Schema.Types.ObjectId, ref: 'Team' }],
        employeeIds: [{ type: Schema.Types.ObjectId, ref: 'User' }],
    },
    { _id: false }
);

const locationSchema = new Schema<IAttendanceLocationDocument>(
    {
        companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true },
        name: { type: String, required: true, trim: true, minlength: 2, maxlength: 100 },
        address: { type: String, trim: true, maxlength: 300, default: '' },
        latitude: { type: Number, required: true, min: -90, max: 90 },
        longitude: { type: Number, required: true, min: -180, max: 180 },
        radiusMeters: {
            type: Number,
            required: true,
            min: GEOFENCE_MIN_RADIUS_METERS,
            max: GEOFENCE_MAX_RADIUS_METERS,
            default: GEOFENCE_DEFAULT_RADIUS_METERS,
        },
        isActive: { type: Boolean, default: true },
        assignment: { type: assignmentSchema, default: () => ({ scope: 'ALL' }) },
        createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        updatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    },
    { timestamps: true, collection: 'attendance_locations' }
);

// Punch-time lookup: the company's active locations.
locationSchema.index({ companyId: 1, isActive: 1 }, { name: 'company_active' });
// Admin list ordering.
locationSchema.index({ companyId: 1, name: 1 }, { name: 'company_name' });

export const AttendanceLocation = model<IAttendanceLocationDocument>('AttendanceLocation', locationSchema);
