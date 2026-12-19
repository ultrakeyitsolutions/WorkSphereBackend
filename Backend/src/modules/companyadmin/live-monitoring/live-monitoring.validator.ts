import { z } from 'zod';

const objectId = z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid ID');
/** Positive whole number with a default and a ceiling (bad input falls back to the default). */
const int = (def: number, max: number) =>
    z
        .string()
        .optional()
        .transform((v) => {
            const n = parseInt(v || '', 10);
            return Number.isFinite(n) ? Math.min(Math.max(n, 1), max) : def;
        });

const WORK_STATUSES = ['WORKING', 'ON_BREAK', 'IN_MEETING', 'ON_LEAVE', 'IDLE', 'OFFLINE', 'CHECKED_OUT', 'NOT_RECORDED'] as const;

export const getLiveOverviewSchema = z.object({
    query: z.object({ forceRefresh: z.enum(['true', 'false']).optional() }).optional(),
});

export const getLiveEmployeesSchema = z.object({
    query: z
        .object({
            search: z.string().max(100).optional(),
            teamId: z.string().max(64).optional(),
            departmentId: z.string().max(100).optional(),
            designation: z.string().max(100).optional(),
            projectId: objectId.optional(),
            presence: z.enum(['ONLINE', 'OFFLINE']).optional(),
            workStatus: z.enum(WORK_STATUSES).optional(),
            attention: z.enum(['LATE', 'LONG_BREAK']).optional(),
            taskStatus: z.string().max(60).optional(),
            sortBy: z.enum(['status', 'lastActivity', 'name', 'recent', 'checkIn', 'worked']).optional(),
            sortOrder: z.enum(['asc', 'desc']).optional(),
            cursor: z.string().optional(),
            limit: int(24, 100),
            page: int(1, 10_000),
            pageSize: z.string().optional(),
        })
        .optional(),
});

export const getLiveEmployeeDetailSchema = z.object({ params: z.object({ employeeId: objectId }) });

export const getLiveActivitySchema = z.object({
    query: z
        .object({
            cursor: z.string().max(80).optional(),
            limit: int(30, 100),
            category: z.enum(['task', 'attendance', 'meeting', 'project', 'presence', 'alert']).optional(),
            eventType: z.string().max(60).optional(),
            employeeId: objectId.optional(),
            projectId: objectId.optional(),
            from: z.string().max(40).optional(),
            to: z.string().max(40).optional(),
        })
        .optional(),
});

export const getLiveProjectsSchema = z.object({
    query: z
        .object({
            status: z.string().max(30).optional(),
            riskOnly: z.enum(['true', 'false']).optional(),
            search: z.string().max(100).optional(),
            cursor: z.string().optional(),
            limit: int(20, 100),
            page: int(1, 10_000),
            pageSize: z.string().optional(),
        })
        .optional(),
});

export const getLiveAttendanceSchema = z.object({
    query: z
        .object({
            date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').optional(),
            teamId: z.string().max(64).optional(),
            departmentId: z.string().max(100).optional(),
            status: z.enum(['ALL', 'PRESENT', 'LATE', 'HALF_DAY', 'NOT_CHECKED_IN', 'ABSENT', 'ON_LEAVE', 'OFF', 'HOLIDAY', 'WEEK_OFF']).optional(),
            cursor: z.string().optional(),
            limit: int(30, 100),
            page: int(1, 10_000),
            pageSize: z.string().optional(),
        })
        .optional(),
});

export const getLiveAlertsSchema = z.object({
    query: z
        .object({
            severity: z.enum(['INFO', 'LOW', 'MEDIUM', 'WARNING', 'HIGH', 'CRITICAL']).optional(),
            alertType: z.string().max(60).optional(),
            status: z.enum(['OPEN', 'ACTIVE', 'ACKNOWLEDGED', 'RESOLVED', 'DISMISSED', 'ALL']).optional(),
            cursor: z.string().optional(),
            limit: int(20, 100),
            page: int(1, 10_000),
            pageSize: z.string().optional(),
        })
        .optional(),
});

export const acknowledgeAlertSchema = z.object({
    params: z.object({ alertId: objectId }),
    body: z.object({ note: z.string().max(500).optional() }).optional(),
});

export const resolveAlertSchema = z.object({
    params: z.object({ alertId: objectId }),
    body: z
        .object({
            note: z.string().max(500).optional(),
            resolutionReason: z.string().max(200).optional(),
        })
        .optional(),
});
