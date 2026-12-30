import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { CompanyService } from './company.service';
import { Plan } from '../plans/plans.model';
import { PlanFeature } from '../plan-features/plan-features.model';

interface PublicPlanFeature {
    key: string;
    name: string;
    description: string;
    category: string;
    type: 'LIMIT' | 'BOOLEAN';
    unit: string;
    enabled: boolean;
    limitType: 'UNLIMITED' | 'LIMITED' | 'NONE';
    value: number | null;
}
import { colorStringSchema } from '../white-label/white-label.schema';
import { validateSubdomain } from '../../../utils/tenant-url.util';
import { sendSuccess, sendError } from '../../../utils/response';
import { env } from '../../../config/env';
import { AppError } from '../../../utils/AppError';
import { catchAsync } from '../../../utils/catchAsync';
import { parseBody } from '../shared/parse-body';
import { LegalService } from '../../legal/legal.service';
import { User } from '../../users/user.model';
import { SignupService } from '../signups/signup.service';
import { paysAtSignup, signupDays } from '../signups/signup-terms';
import { RedisRateLimitStore } from '../../../middleware/redis-rate-limit.store';

/**
 * Public Self-Service Company Registration Routes (no authentication required)
 * Mounted at /api/v1/public/companies and /api/public/companies
 */
const router = Router();

const availabilityLimiter = rateLimit({
    store: new RedisRateLimitStore('company-availability'),
    passOnStoreError: true,
    windowMs: 60_000,
    limit: 60,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { success: false, message: 'Too many availability checks. Please slow down.' },
});

const registerLimiter = rateLimit({
    store: new RedisRateLimitStore('company-register'),
    passOnStoreError: true,
    windowMs: 60 * 60 * 1000, // 1 hour
    limit: 15,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { success: false, message: 'Too many registration attempts from this IP. Please try again later.' },
});

const publicCompanyRegisterSchema = z.object({
    companyName: z
        .string()
        .trim()
        .min(2, { message: 'Company name must be at least 2 characters' })
        .max(100, { message: 'Company name must be at most 100 characters' }),
    subdomain: z
        .string()
        .trim()
        .min(3, { message: 'Subdomain must be at least 3 characters' })
        .max(63, { message: 'Subdomain must be at most 63 characters' })
        .refine((val) => validateSubdomain(val) === null, {
            message: 'Subdomain must contain only lowercase letters, numbers, and hyphens',
        }),
    companyIndustry: z.string().trim().max(80).optional(),
    companySize: z.enum(['STARTUP', 'SME', 'ENTERPRISE'] as const).optional(),
    companyDomain: z
        .string()
        .trim()
        .url({ message: 'Company website must be a valid URL (e.g. https://acme.com)' })
        .optional()
        .or(z.literal('')),
    companyEmail: z.string().trim().email({ message: 'Invalid company email address' }).toLowerCase().optional().or(z.literal('')),
    companyPhone: z.string().trim().max(30).optional(),
    whiteLabelEnabled: z.boolean().optional(),
    displayName: z.string().trim().max(100).optional(),
    appTitle: z.string().trim().max(100).optional(),
    primaryColor: colorStringSchema.optional(),
    secondaryColor: colorStringSchema.optional(),
    adminName: z.string().trim().min(2, { message: 'Admin name must be at least 2 characters' }).max(100),
    adminEmail: z.string().trim().email({ message: 'Admin email must be a valid email address' }).toLowerCase(),
    adminPassword: z.string().min(8, { message: 'Password must be at least 8 characters' }),
    /** The plan picked on the pricing page. Without it the company starts on the default plan. */
    planId: z.string().regex(/^[a-f0-9]{24}$/i, 'Choose a plan').optional(),
    /** Needed while the platform checks email addresses (GET /signup-status). */
    emailCode: z.string().trim().max(10).optional(),
    /** The terms and privacy versions shown on the form. Without them people are asked after signing in. */
    acceptedDocuments: z.array(z.string().regex(/^[a-f0-9]{24}$/i)).max(5).optional(),
});

const emailCodeLimiter = rateLimit({
    store: new RedisRateLimitStore('signup-email-code'),
    passOnStoreError: true,
    windowMs: 60 * 60 * 1000,
    limit: 10,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { success: false, message: 'Too many codes were requested. Please try again later.' },
});

/** GET /signup-status: is signup open, and does the email address have to be confirmed? */
router.get('/signup-status', availabilityLimiter, (_req: Request, res: Response) => sendSuccess(res, 'Signup status', SignupService.status()));

/** POST /email-code { email }: sends the code that `register` asks for. */
router.post('/email-code', emailCodeLimiter, catchAsync(async (req: Request, res: Response) => {
    const { email } = parseBody(z.object({ email: z.string().trim().email('Enter a valid email address').max(254) }), req.body);
    await SignupService.sendCode(email);
    return sendSuccess(res, 'We sent you a code', null);
}));

/**
 * GET /api/v1/public/companies/subdomain-availability?subdomain=acme[&companyName=..]
 */
router.get('/subdomain-availability', availabilityLimiter, async (req: Request, res: Response) => {
    try {
        const subdomain = typeof req.query.subdomain === 'string' ? req.query.subdomain : '';
        const companyName = typeof req.query.companyName === 'string' ? req.query.companyName.slice(0, 200) : undefined;
        const result = await CompanyService.checkSubdomainAvailability(subdomain.slice(0, 100), undefined, companyName);
        return sendSuccess(res, 'Subdomain availability checked', result);
    } catch (error: any) {
        return sendError(res, error.message || 'Failed to check subdomain availability', 500);
    }
});

/**
 * GET /api/v1/public/companies/plans
 * Public list of active subscription tiers for landing page display.
 */
router.get('/plans', availabilityLimiter, async (_req: Request, res: Response) => {
    try {
        const plans = await Plan.find({ isActive: true, isArchived: { $ne: true } })
            .select('_id name code description billingCycle price currency trialPeriodDays isDefault')
            .sort({ price: 1, createdAt: 1 })
            .lean();

        // Feature entitlements configured by Super Admin, fetched in one query for all plans.
        // Only public-safe fields are exposed; inactive features are left out.
        const entitlements = await PlanFeature.find({ planId: { $in: plans.map((p) => p._id) } })
            .populate('featureId', 'key name description category type unit isActive')
            .lean();

        const featuresByPlan = new Map<string, PublicPlanFeature[]>();
        for (const e of entitlements as any[]) {
            const f = e.featureId;
            if (!f || f.isActive === false) continue;
            const list = featuresByPlan.get(String(e.planId)) ?? [];
            list.push({
                key: f.key,
                name: f.name,
                description: f.description ?? '',
                category: f.category,
                type: f.type,
                unit: f.unit,
                enabled: Boolean(e.enabled),
                limitType: e.limitType,
                value: e.value ?? null,
            });
            featuresByPlan.set(String(e.planId), list);
        }

        const result = plans.map((p) => ({
            ...p,
            /** What a new company gets: 0 while it has to pay first, or when a free plan has no day limit. */
            trialPeriodDays: paysAtSignup(p) ? 0 : signupDays(p),
            payFirst: paysAtSignup(p),
            features: (featuresByPlan.get(String(p._id)) ?? []).sort(
                (a, b) =>
                    (a.category || '').localeCompare(b.category || '') || (a.name || '').localeCompare(b.name || '')
            ),
        }));

        return sendSuccess(res, 'Plans fetched successfully', result);
    } catch (error: any) {
        return sendError(res, error.message || 'Failed to fetch plans', 500);
    }
});

/**
 * POST /api/v1/public/companies/register
 * Public self-service tenant registration:
 * Creates Company (with unique subdomain slug), COMPANY_ADMIN user, WhiteLabelSettings,
 * TenantMembership, default Subscription, CompanySettings, AuditLog, & SuperAdmin notifications.
 */
router.post('/register', registerLimiter, async (req: Request, res: Response) => {
    const parsed = publicCompanyRegisterSchema.safeParse(req.body);
    if (!parsed.success) {
        return sendError(res, 'Validation Error', 400, parsed.error.format());
    }

    try {
        const d = parsed.data;
        SignupService.assertOpen();
        if (d.planId && !(await Plan.exists({ _id: d.planId, isActive: true, isArchived: { $ne: true } }))) {
            throw AppError.badRequest('This plan is no longer available. Choose another one.', { code: 'PLAN_UNAVAILABLE' });
        }
        await SignupService.checkCode(d.adminEmail, d.emailCode);
        const needsApproval = env.SIGNUP_MODE === 'APPROVAL';
        const idempotencyKey = (req.headers['idempotency-key'] || req.headers['x-idempotency-key']) as string | undefined;

        const result = await CompanyService.createWithAdmin(
            {
                companyName: d.companyName,
                subdomain: d.subdomain,
                companyIndustry: d.companyIndustry || undefined,
                companySize: d.companySize || 'SME',
                companyDomain: d.companyDomain || undefined,
                companyEmail: d.companyEmail || d.adminEmail,
                companyPhone: d.companyPhone || undefined,
                status: needsApproval ? 'INACTIVE' : 'ACTIVE',
                ...(needsApproval ? { signupStatus: 'PENDING' as const } : {}),
                whiteLabelEnabled: d.whiteLabelEnabled ?? true,
                displayName: d.displayName || d.companyName,
                appTitle: d.appTitle || d.companyName,
                primaryColor: d.primaryColor,
                secondaryColor: d.secondaryColor,
                adminName: d.adminName,
                adminEmail: d.adminEmail,
                adminPassword: d.adminPassword,
                planId: d.planId,
                selfSignup: true,
            },
            undefined,
            idempotencyKey
        );

        await SignupService.finished(d.adminEmail);
        if (d.acceptedDocuments?.length) {
            const admin = await User.findOne({ email: d.adminEmail }).select('_id companyId').lean();
            // A version replaced a moment ago: the new one is asked for after signing in.
            if (admin) await LegalService.accept(String(admin._id), d.acceptedDocuments, String(admin.companyId), req).catch(() => {});
        }

        return sendSuccess(
            res,
            needsApproval ? 'Your signup was received' : 'Company workspace registered successfully',
            { ...result, awaitingApproval: needsApproval },
            201
        );
    } catch (error: any) {
        if (error instanceof AppError) {
            return sendError(res, error.message, error.statusCode, undefined, error.errors?.code);
        }
        if (error.statusCode === 400) {
            return sendError(res, error.message, 400);
        }
        if (error.message?.includes('already exists') || error.code === 11000) {
            const dupSlug = error.code === 11000 && (error.keyPattern?.slug || /slug/.test(error.message || ''));
            return sendError(
                res,
                dupSlug ? 'This subdomain is already taken — please choose another one' : error.message || 'Account already exists',
                409
            );
        }
        return sendError(res, error.message || 'Failed to register company workspace', 500);
    }
});

export default router;
