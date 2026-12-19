import { z } from 'zod';

const objectId = z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid ID');
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const page = z.string().optional().transform((v) => Math.max(parseInt(v || '1', 10) || 1, 1));
const limit = (def: number, max = 100) =>
    z.string().optional().transform((v) => Math.min(Math.max(parseInt(v || String(def), 10) || def, 1), max));
const preset = z.enum(['TODAY', 'YESTERDAY', 'LAST_7_DAYS', 'LAST_30_DAYS', 'THIS_MONTH', 'LAST_MONTH', 'LAST_3_MONTHS', 'EMPLOYMENT', 'CUSTOM']);
const employeeParams = z.object({ employeeId: objectId });

const rangeQuery = {
    dateRange: preset.optional(),
    startDate: ymd.optional(),
    endDate: ymd.optional(),
};

// GET /employees
export const getDetailedEmployeesSchema = z.object({
    query: z
        .object({
            search: z.string().max(100).optional(),
            designationId: objectId.optional(),
            departmentId: objectId.optional(),
            projectId: objectId.optional(),
            presence: z.enum(['ONLINE', 'OFFLINE']).optional(),
            attendanceStatus: z.string().max(30).optional(),
            workStatus: z
                .enum(['WORKING', 'ON_BREAK', 'IN_MEETING', 'ON_LEAVE', 'IDLE', 'OFFLINE', 'CHECKED_OUT', 'CHECKED_IN', 'NOT_RECORDED'])
                .optional(),
            onlyWithAlerts: z.enum(['true', 'false']).optional(),
            sortBy: z.enum(['lastActivity', 'name', 'status', 'alerts', 'worked', 'checkIn']).optional(),
            sortOrder: z.enum(['asc', 'desc']).optional(),
            limit: limit(24),
            pageSize: z.string().optional(),
            page,
        })
        .optional(),
});

export const getEmployeeProfileSchema = z.object({ params: employeeParams });

export const getEmployeeOverviewSchema = z.object({
    params: employeeParams,
    query: z.object(rangeQuery).optional(),
});

export const getEmployeeAnalyticsSchema = getEmployeeOverviewSchema;

export const getEmployeeAttendanceSchema = z.object({
    params: employeeParams,
    query: z
        .object({
            ...rangeQuery,
            month: z.string().regex(/^\d{1,2}$/).optional(),
            year: z.string().regex(/^\d{4}$/).optional(),
            page,
            limit: limit(31, 400),
        })
        .optional(),
});

export const getEmployeeProjectsSchema = z.object({
    params: employeeParams,
    query: z
        .object({
            status: z.string().max(20).optional(),
            search: z.string().max(100).optional(),
        })
        .optional(),
});

export const getEmployeeTasksSchema = z.object({
    params: employeeParams,
    query: z
        .object({
            group: z.enum(['open', 'in_progress', 'review', 'blocked', 'overdue', 'done', 'all']).optional(),
            status: z.string().max(40).optional(),
            priority: z.string().max(20).optional(),
            projectId: objectId.optional(),
            isBlocked: z.enum(['true', 'false']).optional(),
            isOverdue: z.enum(['true', 'false']).optional(),
            startDate: ymd.optional(),
            endDate: ymd.optional(),
            search: z.string().max(100).optional(),
            sortBy: z.enum(['updated', 'due', 'created', 'completed', 'updatedAt', 'createdAt', 'deliveryDate']).optional(),
            sortOrder: z.enum(['asc', 'desc']).optional(),
            page,
            limit: limit(20),
        })
        .optional(),
});

export const getEmployeeMeetingsSchema = z.object({
    params: employeeParams,
    query: z
        .object({
            filter: z.enum(['all', 'upcoming', 'attended', 'missed', 'declined']).optional(),
            status: z.string().max(30).optional(),
            from: z.string().max(40).optional(),
            to: z.string().max(40).optional(),
            search: z.string().max(100).optional(),
            page,
            limit: limit(20),
        })
        .optional(),
});

export const getEmployeeTimelineSchema = z.object({
    params: employeeParams,
    query: z
        .object({
            category: z.enum(['task', 'attendance', 'meeting', 'project', 'presence', 'alert']).optional(),
            eventType: z.string().max(60).optional(),
            projectId: objectId.optional(),
            taskId: objectId.optional(),
            from: z.string().max(40).optional(),
            to: z.string().max(40).optional(),
            cursor: z.string().max(60).optional(),
            limit: limit(30),
        })
        .optional(),
});

export const getEmployeeAlertsSchema = z.object({
    params: employeeParams,
    query: z
        .object({
            status: z.enum(['OPEN', 'ACTIVE', 'ACKNOWLEDGED', 'RESOLVED', 'DISMISSED', 'ALL']).optional(),
            severity: z.string().max(20).optional(),
            page,
            limit: limit(20),
        })
        .optional(),
});

export const acknowledgeEmployeeAlertSchema = z.object({
    params: z.object({ alertId: objectId }),
    body: z.object({ note: z.string().max(500).optional() }).optional(),
});

export const resolveEmployeeAlertSchema = z.object({
    params: z.object({ alertId: objectId }),
    body: z
        .object({
            note: z.string().max(500).optional(),
            resolutionReason: z.string().max(200).optional(),
        })
        .optional(),
});

export const exportEmployeeReportSchema = z.object({
    params: employeeParams,
    query: z
        .object({
            type: z.enum(['SUMMARY', 'WORKLOAD_SUMMARY', 'ATTENDANCE', 'TIME_TRACKING', 'TASKS', 'PROJECTS', 'MEETINGS', 'ACTIVITY']).optional(),
            format: z.enum(['csv', 'json']).optional(),
            ...rangeQuery,
        })
        .optional(),
});
