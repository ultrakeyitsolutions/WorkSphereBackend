import { z } from 'zod';
import {
    ATTENDANCE_LOCATION_SCOPES,
    GEOFENCE_MAX_RADIUS_METERS,
    GEOFENCE_MIN_RADIUS_METERS,
} from './attendance-location.model';

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');

const assignment = z
    .object({
        scope: z.enum(ATTENDANCE_LOCATION_SCOPES),
        departmentIds: z.array(objectId).max(500).optional(),
        teamIds: z.array(objectId).max(500).optional(),
        employeeIds: z.array(objectId).max(5000).optional(),
    })
    .strict();

const locationFields = {
    name: z.string().trim().min(2, 'Name must contain at least 2 characters').max(100),
    address: z.string().trim().max(300).optional(),
    latitude: z.coerce.number().min(-90, 'Latitude must be between -90 and 90').max(90, 'Latitude must be between -90 and 90'),
    longitude: z.coerce
        .number()
        .min(-180, 'Longitude must be between -180 and 180')
        .max(180, 'Longitude must be between -180 and 180'),
    radiusMeters: z.coerce
        .number()
        .min(GEOFENCE_MIN_RADIUS_METERS, `Radius must be at least ${GEOFENCE_MIN_RADIUS_METERS} meters`)
        .max(GEOFENCE_MAX_RADIUS_METERS, `Radius must be at most ${GEOFENCE_MAX_RADIUS_METERS} meters`),
    isActive: z.boolean().optional(),
    assignment: assignment.optional(),
};

const locationIdParams = z.object({ id: objectId });

export const updateGeofenceSettingsSchema = z.object({
    body: z
        .object({
            enabled: z.boolean().optional(),
            maxAccuracyMeters: z.coerce.number().int().min(5).max(5000).optional(),
        })
        .strict()
        .refine((b) => b.enabled !== undefined || b.maxAccuracyMeters !== undefined, {
            message: 'Nothing to update',
        }),
});

export const createAttendanceLocationSchema = z.object({
    body: z.object(locationFields).strict(),
});

export const updateAttendanceLocationSchema = z.object({
    params: locationIdParams,
    body: z
        .object(locationFields)
        .partial()
        .strict()
        .refine((b) => Object.keys(b).length > 0, { message: 'Nothing to update' }),
});

export const setAttendanceLocationStatusSchema = z.object({
    params: locationIdParams,
    body: z.object({ isActive: z.boolean() }).strict(),
});

export const attendanceLocationIdSchema = z.object({
    params: locationIdParams,
});
