import { z } from 'zod';
import { validateSchedulePattern } from './work-schedule';

const objectIdRegex = /^[0-9a-fA-F]{24}$/;
export const idSchema = z.string().regex(objectIdRegex, 'Invalid MongoDB ObjectId');
const timeFormatRegex = /^([01]\d|2[0-3]):([0-5]\d)$/;

const weekOffRuleSchema = z.object({
    weekday: z.number().int().min(1).max(7),
    weeks: z.array(z.number().int().refine((w) => w === -1 || (w >= 1 && w <= 5), 'Weeks must be 1-5 or -1 (last)')).min(1).max(6),
    type: z.enum(['OFF', 'WORKING']).default('OFF'),
});

const rotationSchema = z
    .object({
        type: z.enum(['NONE', 'ALTERNATE_WEEKS', 'DAY_CYCLE']),
        anchorDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Rotation start date must be YYYY-MM-DD').nullable().optional(),
        weekPatterns: z.array(z.array(z.number().int().min(1).max(7)).max(7)).max(8).optional(),
        onDays: z.number().int().min(1).max(31).optional(),
        offDays: z.number().int().min(0).max(31).optional(),
    })
    .nullable();

/** Cross-field checks shared by create & update (rotation needs its own fields). */
const checkPattern = (body: any, ctx: z.RefinementCtx) => {
    const message = validateSchedulePattern({ weekOffRules: body.weekOffRules, rotation: body.rotation });
    if (message) ctx.addIssue({ code: 'custom', message, path: ['rotation'] });
};

export const createShiftSchema = z.object({
    body: z.object({
        name: z.string().trim().min(2, 'Shift name must be at least 2 characters').max(100),
        code: z.string().trim().min(1, 'Shift code is required').max(50),
        startTime: z.string().regex(timeFormatRegex, 'Start time must be in HH:mm 24-hour format (e.g. 09:00, 22:00)'),
        endTime: z.string().regex(timeFormatRegex, 'End time must be in HH:mm 24-hour format (e.g. 17:30, 06:00)'),
        timezone: z.string().trim().optional().default('Asia/Kolkata'),
        gracePeriodMinutes: z.number().min(0).max(240).optional().default(10),
        earlyCheckoutGracePeriodMinutes: z.number().min(0).max(240).optional().default(5),
        workingDays: z.array(z.number().min(1).max(7)).optional().default([1, 2, 3, 4, 5]),
        weekOffRules: z.array(weekOffRuleSchema).max(14).optional().default([]),
        rotation: rotationSchema.optional(),
        breakDurationMinutes: z.number().min(0).max(240).optional().default(0),
        halfDayThresholdMinutes: z.number().min(0).optional().default(240),
        fullDayThresholdMinutes: z.number().min(0).optional().default(480),
        overtimeThresholdMinutes: z.number().min(0).optional().default(0),
        isActive: z.boolean().optional().default(true),
        isDefault: z.boolean().optional().default(false),
        description: z.string().trim().max(500).optional().default(''),
    }).superRefine(checkPattern),
});

export const updateShiftSchema = z.object({
    params: z.object({
        shiftId: idSchema,
    }),
    body: z.object({
        name: z.string().trim().min(2).max(100).optional(),
        code: z.string().trim().min(1).max(50).optional(),
        startTime: z.string().regex(timeFormatRegex, 'Start time must be in HH:mm 24-hour format').optional(),
        endTime: z.string().regex(timeFormatRegex, 'End time must be in HH:mm 24-hour format').optional(),
        timezone: z.string().trim().optional(),
        gracePeriodMinutes: z.number().min(0).max(240).optional(),
        earlyCheckoutGracePeriodMinutes: z.number().min(0).max(240).optional(),
        workingDays: z.array(z.number().min(1).max(7)).optional(),
        weekOffRules: z.array(weekOffRuleSchema).max(14).optional(),
        rotation: rotationSchema.optional(),
        breakDurationMinutes: z.number().min(0).max(240).optional(),
        halfDayThresholdMinutes: z.number().min(0).optional(),
        fullDayThresholdMinutes: z.number().min(0).optional(),
        overtimeThresholdMinutes: z.number().min(0).optional(),
        isActive: z.boolean().optional(),
        isDefault: z.boolean().optional(),
        description: z.string().trim().max(500).optional(),
    }).superRefine(checkPattern),
});

export const shiftParamSchema = z.object({
    params: z.object({
        shiftId: idSchema,
    }),
});

export const listShiftQuerySchema = z.object({
    query: z.object({
        page: z.string().optional(),
        limit: z.string().optional(),
        search: z.string().optional(),
        isActive: z.string().optional(),
        sortBy: z.string().optional(),
        sortOrder: z.enum(['asc', 'desc']).optional(),
    }),
});

export const assignShiftSchema = z.object({
    body: z.object({
        employeeId: idSchema,
        shiftId: idSchema,
        effectiveFrom: z.string().or(z.date()),
        effectiveTo: z.string().or(z.date()).optional().nullable(),
        reason: z.string().trim().max(500).optional().nullable(),
    }),
});

export const bulkAssignShiftSchema = z.object({
    body: z.object({
        employeeIds: z.array(idSchema).optional(),
        teamId: idSchema.optional(),
        shiftId: idSchema,
        effectiveFrom: z.string().or(z.date()),
        effectiveTo: z.string().or(z.date()).optional().nullable(),
        reason: z.string().trim().max(500).optional().nullable(),
    }).refine(
        (data) => (Array.isArray(data.employeeIds) && data.employeeIds.length > 0) || Boolean(data.teamId),
        { message: 'Please select at least one employee or a team' }
    ),
});

export const listShiftAssignmentQuerySchema = z.object({
    query: z.object({
        page: z.string().optional(),
        limit: z.string().optional(),
        search: z.string().optional(),
        shiftId: idSchema.optional(),
        employeeId: idSchema.optional(),
        status: z.enum(['ACTIVE', 'SCHEDULED', 'EXPIRED', 'CANCELLED']).optional(),
        date: z.string().optional(),
        sortBy: z.string().optional(),
        sortOrder: z.enum(['asc', 'desc']).optional(),
    }),
});

export const employeeParamSchema = z.object({
    params: z.object({
        employeeId: z.string().refine(
            (val) => val === 'me' || objectIdRegex.test(val),
            { message: 'Invalid employeeId' }
        ),
    }),
});

export const shiftCalendarQuerySchema = z.object({
    query: z.object({
        startDate: z.string().optional(),
        endDate: z.string().optional(),
        shiftId: idSchema.optional(),
        employeeId: idSchema.optional(),
        teamId: idSchema.optional(),
        departmentId: idSchema.optional(),
    }),
});
