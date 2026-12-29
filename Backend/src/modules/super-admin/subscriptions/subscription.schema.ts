import { z } from 'zod';
import { Types } from 'mongoose';

const objectIdSchema = z.string().refine((val) => Types.ObjectId.isValid(val), {
    message: 'Invalid ObjectId format',
});

// Create subscription
export const createSubscriptionSchema = z.object({
    body: z.object({
        planId: objectIdSchema,
        periodStart: z.string().datetime().optional(), // ISO string
    }),
});

// Upgrade / Downgrade subscription
export const changePlanSchema = z.object({
    body: z.object({
        planId: objectIdSchema,
        effectiveImmediate: z.boolean().default(true),
    }),
});

// Pause subscription
export const pauseSubscriptionSchema = z.object({
    body: z.object({
        pauseFrom: z.string().datetime().optional(),
        resumeAt: z.string().datetime().optional(),
        reason: z.string().optional(),
    }),
});

// Resume subscription
export const resumeSubscriptionSchema = z.object({
    body: z.object({
        resumeImmediate: z.boolean().default(true),
    }),
});

// Cancel subscription
export const cancelSubscriptionSchema = z.object({
    body: z.object({
        cancelImmediate: z.boolean().default(false),
        reason: z.string().optional(),
        /** Stop at this exact moment (ISO-8601 with offset). Takes precedence over cancelImmediate. */
        effectiveAt: z.string().datetime({ offset: true }).optional(),
    }),
});

// Grant Complimentary subscription
export const complimentarySubscriptionSchema = z.object({
    body: z.object({
        planId: objectIdSchema,
        reason: z.string().min(1, 'Reason is required for complimentary grants'),
        durationDays: z.number().int().positive().optional(),
        periodEnd: z.string().datetime().optional(),
    }),
});

/** Longer trials are possible by extending (up to a year in total, see trial.service.ts). */
const trialDays = z.number().int().min(1).max(90);
export const startTrialSchema = z.object({ body: z.object({ planId: objectIdSchema, days: trialDays }) });
export const extendTrialSchema = z.object({ body: z.object({ days: trialDays }) });
export const endTrialSchema = z.object({ body: z.object({ reason: z.string().trim().max(500).optional() }) });
export const convertTrialSchema = z.object({
    body: z.object({ planId: objectIdSchema.optional(), note: z.string().trim().min(3, 'Say how this was paid').max(500) }),
});

export type CreateSubscriptionInput = z.infer<typeof createSubscriptionSchema>['body'];
export type ChangePlanInput = z.infer<typeof changePlanSchema>['body'];
export type PauseSubscriptionInput = z.infer<typeof pauseSubscriptionSchema>['body'];
export type ResumeSubscriptionInput = z.infer<typeof resumeSubscriptionSchema>['body'];
export type CancelSubscriptionInput = z.infer<typeof cancelSubscriptionSchema>['body'];
export type ComplimentarySubscriptionInput = z.infer<typeof complimentarySubscriptionSchema>['body'];
