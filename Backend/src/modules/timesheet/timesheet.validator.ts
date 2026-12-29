import { z } from 'zod';

// ─── Shared ───────────────────────────────────────────────────────────────────

const dateStringSchema = z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be a valid date in YYYY-MM-DD format');

const optionalObjectId = z
    .string()
    .min(1, 'Invalid ID')
    .optional();

// ─── Main Timesheet Query ─────────────────────────────────────────────────────

export const timesheetQuerySchema = z.object({
    query: z.object({
        startDate:  dateStringSchema,
        endDate:    dateStringSchema,
        employeeId: optionalObjectId,
        projectId:  optionalObjectId,
        page:       z.coerce.number().int().min(1).default(1),
        pageSize:   z.coerce.number().int().min(1).max(100).default(20)
    }).refine(data => data.startDate <= data.endDate, {
        message: 'startDate must be on or before endDate',
        path: ['startDate']
    })
});

export type TimesheetQueryInput = z.infer<typeof timesheetQuerySchema>['query'];

// ─── Trend ────────────────────────────────────────────────────────────────────

export const trendQuerySchema = z.object({
    query: z.object({
        startDate:  dateStringSchema,
        endDate:    dateStringSchema,
        employeeId: optionalObjectId,
        projectId:  optionalObjectId
    }).refine(data => data.startDate <= data.endDate, {
        message: 'startDate must be on or before endDate',
        path: ['startDate']
    })
});

// ─── Period Comparison ────────────────────────────────────────────────────────

export const comparisonQuerySchema = z.object({
    query: z.object({
        currentStart:  dateStringSchema,
        currentEnd:    dateStringSchema,
        previousStart: dateStringSchema,
        previousEnd:   dateStringSchema,
        employeeId:    optionalObjectId,
        projectId:     optionalObjectId
    }).refine(data => data.currentStart <= data.currentEnd, {
        message: 'currentStart must be on or before currentEnd',
        path: ['currentStart']
    }).refine(data => data.previousStart <= data.previousEnd, {
        message: 'previousStart must be on or before previousEnd',
        path: ['previousStart']
    })
});

// ─── Project Distribution ─────────────────────────────────────────────────────

export const projectDistributionQuerySchema = z.object({
    query: z.object({
        startDate:  dateStringSchema,
        endDate:    dateStringSchema,
        employeeId: optionalObjectId,
        projectId:  optionalObjectId
    }).refine(data => data.startDate <= data.endDate, {
        message: 'startDate must be on or before endDate',
        path: ['startDate']
    })
});

// ─── Anomalies ────────────────────────────────────────────────────────────────

export const anomaliesQuerySchema = z.object({
    query: z.object({
        startDate:  dateStringSchema,
        endDate:    dateStringSchema,
        employeeId: optionalObjectId,
        projectId:  optionalObjectId
    }).refine(data => data.startDate <= data.endDate, {
        message: 'startDate must be on or before endDate',
        path: ['startDate']
    })
});

// ─── Timeline ─────────────────────────────────────────────────────────────────

export const timelineParamsSchema = z.object({
    params: z.object({
        date: dateStringSchema
    }),
    query: z.object({
        employeeId: optionalObjectId
    })
});

// ─── Submit Timesheet ─────────────────────────────────────────────────────────

export const submitTimesheetSchema = z.object({
    body: z.object({
        periodStart: dateStringSchema,
        periodEnd:   dateStringSchema
    }).refine(data => data.periodStart <= data.periodEnd, {
        message: 'periodStart must be on or before periodEnd',
        path: ['periodStart']
    })
});

// ─── Approve / Lock ───────────────────────────────────────────────────────────

export const approvalParamsSchema = z.object({
    params: z.object({
        id: z.string().min(1, 'Invalid timesheet approval ID')
    })
});

// ─── Reject ───────────────────────────────────────────────────────────────────

export const rejectTimesheetSchema = z.object({
    params: z.object({
        id: z.string().min(1, 'Invalid timesheet approval ID')
    }),
    body: z.object({
        reason: z.string().min(1, 'Rejection reason is required').max(1000)
    })
});

// ─── Correction ───────────────────────────────────────────────────────────────

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a time like 09:30');

/** Admin fixes check-in / check-out for one employee-day. Times are in the company timezone. */
export const correctionSchema = z.object({
    body: z.object({
        userId:   z.string().regex(/^[0-9a-fA-F]{24}$/, 'Choose an employee'),
        date:     dateStringSchema,
        checkIn:  hhmm.nullable().optional(),
        checkOut: hhmm.nullable().optional(),
        reason:   z.string().trim().min(3, 'Please give a short reason').max(1000)
    }).refine(d => d.checkIn || d.checkOut, { message: 'Enter a check-in or check-out time', path: ['checkIn'] })
});

export const approvalsListSchema = z.object({
    query: z.object({
        status:   z.enum(['SUBMITTED', 'APPROVED', 'REJECTED', 'LOCKED']).optional(),
        page:     z.coerce.number().int().min(1).default(1),
        pageSize: z.coerce.number().int().min(1).max(100).default(20)
    })
});
