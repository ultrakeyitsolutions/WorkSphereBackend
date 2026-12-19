import { z } from 'zod';
import { AttendanceStatus } from './attendance.types';

const dateRegex = /^\d{4}-\d{2}-\d{2}$/;

export const companyAttendanceSummaryQuerySchema = z.object({
    query: z
        .object({
            date: z
                .string()
                .regex(dateRegex, 'Date must be formatted as YYYY-MM-DD')
                .optional(),
            startDate: z
                .string()
                .regex(dateRegex, 'startDate must be formatted as YYYY-MM-DD')
                .optional(),
            endDate: z
                .string()
                .regex(dateRegex, 'endDate must be formatted as YYYY-MM-DD')
                .optional(),
            departmentId: z.string().optional(),
        })
        .refine(
            (data) => {
                if (data.startDate && data.endDate) {
                    return data.startDate <= data.endDate;
                }
                return true;
            },
            {
                message: 'startDate must be on or before endDate',
                path: ['endDate'],
            }
        ),
});

export const lateArrivalsQuerySchema = z.object({
    query: z
        .object({
            date: z
                .string()
                .regex(dateRegex, 'Date must be formatted as YYYY-MM-DD')
                .optional(),
            startDate: z
                .string()
                .regex(dateRegex, 'startDate must be formatted as YYYY-MM-DD')
                .optional(),
            endDate: z
                .string()
                .regex(dateRegex, 'endDate must be formatted as YYYY-MM-DD')
                .optional(),
            limit: z.coerce.number().min(1).max(50).optional().default(5),
            page: z.coerce.number().min(1).optional().default(1),
            departmentId: z.string().optional(),
        })
        .refine(
            (data) => {
                if (data.startDate && data.endDate) {
                    return data.startDate <= data.endDate;
                }
                return true;
            },
            {
                message: 'startDate must be on or before endDate',
                path: ['endDate'],
            }
        ),
});

export const companyAttendanceRecordsQuerySchema = z.object({
    query: z
        .object({
            date: z
                .string()
                .regex(dateRegex, 'Date must be formatted as YYYY-MM-DD')
                .optional(),
            startDate: z
                .string()
                .regex(dateRegex, 'startDate must be formatted as YYYY-MM-DD')
                .optional(),
            endDate: z
                .string()
                .regex(dateRegex, 'endDate must be formatted as YYYY-MM-DD')
                .optional(),
            employeeId: z.string().optional(),
            status: z.nativeEnum(AttendanceStatus).optional(),
            lateOnly: z.union([z.boolean(), z.string()]).optional(),
            incompleteOnly: z.union([z.boolean(), z.string()]).optional(),
            page: z.coerce.number().min(1).optional().default(1),
            limit: z.coerce.number().min(1).max(100).optional().default(20),
            sortBy: z.string().optional().default('date'),
            sortOrder: z.enum(['asc', 'desc']).optional().default('desc'),
        })
        .refine(
            (data) => {
                if (data.startDate && data.endDate) {
                    return data.startDate <= data.endDate;
                }
                return true;
            },
            {
                message: 'startDate must be on or before endDate',
                path: ['endDate'],
            }
        ),
});

export const memberAttendanceHistoryQuerySchema = z.object({
    query: z
        .object({
            startDate: z
                .string()
                .regex(dateRegex, 'startDate must be formatted as YYYY-MM-DD')
                .optional(),
            endDate: z
                .string()
                .regex(dateRegex, 'endDate must be formatted as YYYY-MM-DD')
                .optional(),
            status: z.nativeEnum(AttendanceStatus).optional(),
            page: z.coerce.number().min(1).optional().default(1),
            limit: z.coerce.number().min(1).max(90).optional().default(20),
        })
        .refine(
            (data) => {
                if (data.startDate && data.endDate) {
                    return data.startDate <= data.endDate;
                }
                return true;
            },
            {
                message: 'startDate must be on or before endDate',
                path: ['endDate'],
            }
        ),
});

// ─── Holidays ───────────────────────────────────────────────────────────────

const objectId = z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid id');
const holidayScopeSchema = z
    .object({
        shiftIds: z.array(objectId).max(200).optional(),
        teamIds: z.array(objectId).max(200).optional(),
        designationIds: z.array(objectId).max(200).optional(),
    })
    .optional();

const holidayFields = {
    name: z.string().trim().min(2, 'Name must be at least 2 characters').max(150),
    date: z.string().regex(dateRegex, 'Date must be formatted as YYYY-MM-DD'),
    description: z.string().trim().max(500).optional(),
    isRecurring: z.boolean().optional(),
    type: z.enum(['PUBLIC', 'FESTIVAL', 'COMPANY', 'OPTIONAL', 'WORKING_DAY']).optional(),
    isHalfDay: z.boolean().optional(),
    halfDayPeriod: z.enum(['FIRST_HALF', 'SECOND_HALF']).nullable().optional(),
    scope: holidayScopeSchema,
    status: z.enum(['DRAFT', 'PUBLISHED']).optional(),
};

const halfDayRule = (b: any, ctx: z.RefinementCtx) => {
    if (b.isHalfDay && !b.halfDayPeriod) ctx.addIssue({ code: 'custom', message: 'Pick which half of the day is off.', path: ['halfDayPeriod'] });
    if (b.type === 'WORKING_DAY' && b.isHalfDay) ctx.addIssue({ code: 'custom', message: 'A working day cannot be a half day.', path: ['isHalfDay'] });
};

export const createHolidaySchema = z.object({
    body: z.object(holidayFields).superRefine(halfDayRule),
});

export const updateHolidaySchema = z.object({
    params: z.object({ id: objectId }),
    body: z.object(holidayFields).partial().superRefine(halfDayRule),
});

const yearParam = z.object({ year: z.coerce.number().int().min(2000).max(2100) });

export const holidayYearSchema = z.object({ params: yearParam });

export const updateHolidayCalendarSchema = z.object({
    params: yearParam,
    body: z.object({ optionalQuota: z.number().int().min(0).max(30).optional() }),
});

export const copyHolidaysSchema = z.object({
    body: z.object({
        fromYear: z.number().int().min(2000).max(2100),
        toYear: z.number().int().min(2000).max(2100),
    }),
});

export const optionalHolidayPickSchema = z.object({
    params: z.object({ id: objectId }),
    body: z.object({ date: z.string().regex(dateRegex, 'Date must be formatted as YYYY-MM-DD'), picked: z.boolean() }),
});

export const compOffReviewSchema = z.object({
    params: z.object({ id: objectId }),
    body: z.object({ note: z.string().trim().max(500).optional() }).optional().default({}),
});
