import mongoose from 'mongoose';
import { z } from 'zod';
import { createSmtpTransport } from '../../../config/mail';
import { env } from '../../../config/env';
import { decrypt, encrypt } from '../../../utils/encryption';
import { AppError } from '../../../utils/AppError';
import { AuditLogService } from '../../audit-logs/audit-log.service';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { GSTIN_RE } from '../../payments/invoice-tax';
import { Company } from '../companies/company.model';
import { Plan } from '../plans/plans.model';
import { ipMatcher, parseIpRule } from '../../../utils/ip-rules';
import { IIpRules, IMaintenance, IPlatformSettings, PLATFORM_SETTINGS_ID, PlatformSettings } from './platform-settings.model';

/** Other servers pick up a change within this time; the one that saved it at once. */
const REFRESH_MS = 15_000;
const INVOICE_NUMBER_MAX = 16; // GST rule 46(b)
const DEFAULT_MESSAGE = "We're updating WorkSphere. You can still look things up, but changes are paused. We'll be back soon.";

export const billingSettingsSchema = z
    .object({
        BILLING_SELLER_NAME: z.string().trim().min(1, 'Enter the legal name').max(200),
        BILLING_SELLER_ADDRESS: z.string().trim().max(500),
        BILLING_GSTIN: z.string().trim().toUpperCase().refine((v) => !v || GSTIN_RE.test(v), 'This is not a valid GSTIN (15 characters, for example 29ABCDE1234F1Z5)'),
        BILLING_GST_RATE: z.number().min(0).max(50),
        invoicePrefix: z.string().trim().toUpperCase().regex(/^[A-Z0-9/-]{0,10}$/, 'Use up to 10 letters, numbers, "-" or "/"'),
        invoiceNext: z.number().int().min(1).max(9_999_999),
    })
    .strict()
    .refine((v) => !v.BILLING_GSTIN || v.BILLING_GST_RATE > 0, { path: ['BILLING_GST_RATE'], message: 'Enter the GST rate that goes with this GSTIN' });

export const generalSettingsSchema = z
    .object({
        APP_NAME: z.string().trim().max(60).regex(/^[^"<>&\r\n]*$/, 'Leave quotes, & and angle brackets out of the product name'),
        SUPPORT_EMAIL: z.string().trim().max(254).refine((v) => !v || z.string().email().safeParse(v).success, 'Enter a valid support email address'),
        /** The plan of a company that signs up. Null: leave it as it is. */
        defaultPlanId: z.string().regex(/^[a-f0-9]{24}$/i, 'Choose a plan').nullable(),
        INVITATION_EXPIRES_DAYS: z.number().int().min(1).max(60),
        RATE_LIMIT_MAX_AUTH: z.number().int().min(300).max(100_000),
        RATE_LIMIT_MAX_UNAUTH: z.number().int().min(50).max(20_000),
    })
    .strict();

export const securitySettingsSchema = z
    .object({
        SUPER_ADMIN_MFA_REQUIRED: z.boolean(),
        LOGIN_MAX_FAILED_ATTEMPTS: z.number().int().min(3).max(50),
        LOGIN_LOCKOUT_MINUTES: z.number().int().min(1).max(1440),
        IMPERSONATION_SESSION_TTL_MINUTES: z.number().int().min(5).max(240),
    })
    .strict();

export const subscriptionSettingsSchema = z
    .object({
        SUBSCRIPTION_GRACE_DAYS: z.number().int().min(0).max(60),
        SUBSCRIPTION_AUTO_SUSPEND_DAYS: z.number().int().min(0).max(365),
        RAZORPAY_AUTOPAY_ENABLED: z.boolean(),
    })
    .strict();

export const mailSettingsSchema = z
    .object({
        MAIL_HOST: z.string().trim().toLowerCase().min(1, 'Enter the mail server').max(253).regex(/^[a-z0-9.-]+$/, 'Enter only the name of the mail server, for example smtp.example.com'),
        MAIL_PORT: z.number().int().min(1).max(65535),
        MAIL_ENCRYPTION: z.enum(['tls', 'ssl', 'none']),
        MAIL_USERNAME: z.string().trim().max(254),
        /** Empty: keep the saved one. */
        password: z.string().max(500).default(''),
        MAIL_FROM_NAME: z.string().trim().min(1, 'Enter a sender name').max(80).regex(/^[^"<>\r\n]*$/, 'Leave out quotes and angle brackets'),
        MAIL_FROM_ADDRESS: z.string().trim().toLowerCase().email('Enter a valid sender address').max(254),
    })
    .strict();
type MailInput = z.infer<typeof mailSettingsSchema>;

export const maintenanceSchema = z
    .object({
        enabled: z.boolean(),
        message: z.string().trim().max(300).default(''),
        until: z.string().datetime({ offset: true }).nullable().default(null),
    })
    .strict();

export const signupSettingsSchema = z
    .object({
        SIGNUP_MODE: z.enum(['OPEN', 'APPROVAL', 'CLOSED']),
        SIGNUP_VERIFY_EMAIL: z.boolean(),
        SIGNUP_REQUIRE_PAYMENT: z.boolean().optional(),
        SIGNUP_PAY_LATER_DAYS: z.number().int().min(1).max(90).optional(),
    })
    .strict();

export const dataSettingsSchema = z
    .object({
        AUDIT_LOG_RETENTION_DAYS: z.number().int().max(3650, 'Keep logs for at most 3650 days, or forever')
            .refine((d) => d === 0 || d >= 90, 'Keep logs for at least 90 days'),
        COMPANY_PURGE_AFTER_DAYS: z.number().int().min(0).max(3650, 'Erase after at most 3650 days, or never')
            .refine((d) => d === 0 || d >= 7, 'Wait at least 7 days before erasing data'),
    })
    .strict();

const ipRuleList = z
    .array(z.object({ ip: z.string(), note: z.string().trim().max(120).default('') }).strict())
    .max(200, 'Use at most 200 entries per list')
    .transform((rules, ctx) =>
        rules.map((r) => {
            const ip = parseIpRule(r.ip);
            if (!ip) ctx.addIssue({ code: 'custom', message: `"${r.ip.slice(0, 60)}" is not an IP address or range (for example 203.0.113.7 or 203.0.113.0/24)` });
            return { ip: ip || '', note: r.note };
        })
    );
export const ipRulesSchema = z.object({ superAdminAllow: ipRuleList, block: ipRuleList }).strict();

const BILLING_KEYS = ['BILLING_SELLER_NAME', 'BILLING_SELLER_ADDRESS', 'BILLING_GSTIN', 'BILLING_GST_RATE'] as const;
const GENERAL_KEYS = Object.keys(generalSettingsSchema.shape).filter((k) => k !== 'defaultPlanId');
const SECURITY_KEYS = Object.keys(securitySettingsSchema.shape);
const SUBSCRIPTION_KEYS = Object.keys(subscriptionSettingsSchema.shape);
const MAIL_KEYS = Object.keys(mailSettingsSchema.shape).filter((k) => k !== 'password');
const SIGNUP_KEYS = Object.keys(signupSettingsSchema.shape);
const DATA_KEYS = Object.keys(dataSettingsSchema.shape);
const KEYS = [...BILLING_KEYS, ...GENERAL_KEYS, ...SECURITY_KEYS, ...SUBSCRIPTION_KEYS, ...MAIL_KEYS, 'MAIL_DRIVER', 'MAIL_PASSWORD', ...SIGNUP_KEYS, ...DATA_KEYS] as const;

const pick = (keys: readonly string[], from: any) => Object.fromEntries(keys.map((k) => [k, from[k]]));
/** What .env says, kept because `env` itself is overwritten below. */
const envDefaults: Record<string, any> = pick(KEYS, env);

const OFF: IMaintenance = { enabled: false, message: '', until: null };
let maintenance: IMaintenance = OFF;
const nobody = () => false;
let isBlocked: (ip: string | null | undefined) => boolean = nobody;
let isSuperAdminIp: ((ip: string | null | undefined) => boolean) | null = null;
let timer: NodeJS.Timeout | null = null;

const formatNumber = (prefix: string, n: number) => `${prefix}${String(n).padStart(5, '0')}`;

/**
 * Settings a super admin changes on screen instead of in .env. They are stored once in the database
 * and copied over the matching `env` values on every server, so all code keeps reading `env`.
 */
export class PlatformSettingsService {
    static maintenance(): IMaintenance {
        return maintenance;
    }

    static ipBlocked(ip: string | null | undefined): boolean {
        return !env.IP_RULES_DISABLED && isBlocked(ip);
    }

    /** May this address use the superadmin area? True while no list is set up. */
    static superAdminIpAllowed(ip: string | null | undefined): boolean {
        return env.IP_RULES_DISABLED || !isSuperAdminIp || isSuperAdminIp(ip);
    }

    /** Loads the settings, then keeps this server in step with the others. */
    static async start(): Promise<void> {
        await this.refresh();
        if (timer) return;
        timer = setInterval(() => {
            this.refresh().catch((err) => console.error('[PlatformSettings] refresh failed, keeping the last values:', err?.message));
        }, REFRESH_MS);
        timer.unref?.();
    }

    static async refresh(): Promise<void> {
        if (mongoose.connection.readyState !== 1) return;
        this.apply(await PlatformSettings.findById(PLATFORM_SETTINGS_ID).lean());
    }

    private static apply(doc: IPlatformSettings | null): void {
        for (const key of KEYS) (env as any)[key] = doc?.overrides?.[key] ?? envDefaults[key];
        const password = doc?.overrides?.MAIL_PASSWORD;
        if (typeof password === 'string' && password) {
            try {
                env.MAIL_PASSWORD = decrypt(password);
            } catch {
                env.MAIL_PASSWORD = '';
                console.error('[PlatformSettings] the saved mail password cannot be read (was MFA_ENCRYPTION_KEY changed?). Enter it again in the platform settings.');
            }
        }
        maintenance = doc?.maintenance?.enabled
            ? { enabled: true, message: doc.maintenance.message || DEFAULT_MESSAGE, until: doc.maintenance.until || null }
            : OFF;
        const allow = doc?.ipRules?.superAdminAllow ?? [];
        const block = doc?.ipRules?.block ?? [];
        isSuperAdminIp = allow.length ? ipMatcher(allow.map((r) => r.ip)) : null;
        isBlocked = block.length ? ipMatcher(block.map((r) => r.ip)) : nobody;
    }

    static async get() {
        const doc = await PlatformSettings.findById(PLATFORM_SETTINGS_ID).lean();
        this.apply(doc);
        const [plans, deleted] = await Promise.all([
            Plan.find({ isActive: true, isArchived: { $ne: true } }).select('name price isDefault').sort({ price: 1 }).lean(),
            Company.find({ status: 'DELETED', purgedAt: null, deletedAt: { $ne: null } }).select('deletedAt').sort({ deletedAt: 1 }).limit(1000).lean(),
        ]);
        return {
            billing: {
                ...pick(BILLING_KEYS, env),
                invoicePrefix: doc?.invoiceSeries?.prefix ?? '',
                invoiceNext: doc?.invoiceSeries?.next ?? 1,
                invoiceSeriesActive: Boolean(doc?.invoiceSeries),
            },
            general: { ...pick(GENERAL_KEYS, env), defaultPlanId: String(plans.find((p: any) => p.isDefault)?._id ?? '') || null },
            plans: plans.map((p: any) => ({ id: String(p._id), name: p.name })),
            security: pick(SECURITY_KEYS, env),
            subscriptions: pick(SUBSCRIPTION_KEYS, env),
            /** `saved`: set on this page; otherwise the values come from the server's .env. */
            mail: { ...pick(MAIL_KEYS, env), hasPassword: Boolean(env.MAIL_PASSWORD), saved: Boolean(doc?.overrides?.MAIL_HOST) },
            signup: pick(SIGNUP_KEYS, env),
            /** When the companies were deleted whose data is still there. */
            data: { ...pick(DATA_KEYS, env), deletedCompanies: deleted.map((c: any) => c.deletedAt) },
            ipRules: { superAdminAllow: doc?.ipRules?.superAdminAllow ?? [], block: doc?.ipRules?.block ?? [], disabled: env.IP_RULES_DISABLED },
            maintenance: {
                enabled: Boolean(doc?.maintenance?.enabled),
                message: doc?.maintenance?.message ?? '',
                until: doc?.maintenance?.until ?? null,
                defaultMessage: DEFAULT_MESSAGE,
            },
            updatedAt: doc?.updatedAt ?? null,
        };
    }

    static async saveBilling(input: z.infer<typeof billingSettingsSchema>, actorId: string) {
        const { invoicePrefix, invoiceNext, ...values } = input;
        if (formatNumber(invoicePrefix, invoiceNext).length > INVOICE_NUMBER_MAX) {
            throw AppError.badRequest(`An invoice number can have at most ${INVOICE_NUMBER_MAX} characters. Shorten the prefix.`);
        }
        await this.ensureDocument();
        const overrides = Object.fromEntries(Object.entries(values).map(([k, v]) => [`overrides.${k}`, v]));
        const first = await PlatformSettings.updateOne(
            { _id: PLATFORM_SETTINGS_ID, invoiceSeries: null },
            { $set: { ...overrides, invoiceSeries: { prefix: invoicePrefix, next: invoiceNext, startedAt: new Date() }, updatedBy: actorId } }
        );
        // Same prefix: numbers may only go up, or two invoices would share one. Checked in the same
        // write, because a payment may take a number at this very moment.
        const saved = first.matchedCount ? first : await PlatformSettings.updateOne(
            {
                _id: PLATFORM_SETTINGS_ID,
                $or: [
                    { 'invoiceSeries.prefix': { $ne: invoicePrefix } },
                    { 'invoiceSeries.next': { $lte: invoiceNext } },
                ],
            },
            {
                $set: {
                    ...overrides,
                    'invoiceSeries.prefix': invoicePrefix,
                    'invoiceSeries.next': invoiceNext,
                    updatedBy: actorId,
                },
            }
        );
        if (!saved.matchedCount) {
            const now = await PlatformSettings.findById(PLATFORM_SETTINGS_ID).lean();
            throw AppError.conflict(
                `Invoices up to ${formatNumber(invoicePrefix, (now?.invoiceSeries?.next ?? 1) - 1)} already exist. The next number must be ${now?.invoiceSeries?.next} or higher, or use a new prefix.`
            );
        }
        this.audit(AuditAction.PLATFORM_SETTINGS_UPDATED, actorId, 'Billing and tax settings changed', { ...input });
        return this.get();
    }

    static async saveGeneral(input: z.infer<typeof generalSettingsSchema>, actorId: string) {
        const { defaultPlanId, ...values } = input;
        if (defaultPlanId) {
            const plan = await Plan.findOne({ _id: defaultPlanId, isActive: true, isArchived: { $ne: true } }).select('isDefault name').lean();
            if (!plan) throw AppError.badRequest('This plan is not active any more. Choose another one.');
            if (!plan.isDefault) {
                // The new one first: there is never a moment without a default plan.
                await Plan.updateOne({ _id: defaultPlanId }, { $set: { isDefault: true } });
                await Plan.updateMany({ isDefault: true, _id: { $ne: defaultPlanId } }, { $set: { isDefault: false } });
                this.audit(AuditAction.PLATFORM_SETTINGS_UPDATED, actorId, `Default plan changed to "${plan.name}"`, { defaultPlanId });
            }
        }
        return this.saveOverrides(values, actorId, 'Platform settings changed');
    }

    static async saveSecurity(input: z.infer<typeof securitySettingsSchema>, actorId: string) {
        return this.saveOverrides(input, actorId, 'Security settings changed');
    }

    static async saveSubscriptions(input: z.infer<typeof subscriptionSettingsSchema>, actorId: string) {
        const saved = await this.saveOverrides(input, actorId, 'Subscription rules changed');
        const { EntitlementService } = await import('../../../services/entitlement.service.js');
        EntitlementService.clearAllCache();
        return saved;
    }

    static async saveMail(input: MailInput, actorId: string) {
        const { password: _typed, ...values } = input;
        const password = this.mailPassword(input);
        await this.ensureDocument();
        await PlatformSettings.updateOne(
            { _id: PLATFORM_SETTINGS_ID },
            {
                $set: {
                    ...Object.fromEntries(Object.entries({ ...values, MAIL_DRIVER: 'smtp', MAIL_PASSWORD: password ? encrypt(password) : '' }).map(([k, v]) => [`overrides.${k}`, v])),
                    updatedBy: actorId,
                },
            }
        );
        this.audit(AuditAction.PLATFORM_SETTINGS_UPDATED, actorId, 'Mail server settings changed', { ...values, passwordChanged: Boolean(input.password) });
        return this.get();
    }

    /** Back to the mail settings of the server's .env. */
    static async resetMail(actorId: string) {
        await PlatformSettings.updateOne(
            { _id: PLATFORM_SETTINGS_ID },
            { $unset: Object.fromEntries([...MAIL_KEYS, 'MAIL_DRIVER', 'MAIL_PASSWORD'].map((k) => [`overrides.${k}`, ''])), $set: { updatedBy: actorId } }
        );
        this.audit(AuditAction.PLATFORM_SETTINGS_UPDATED, actorId, 'Mail server settings set back to the ones on the server', {});
        return this.get();
    }

    /** Sends a real email with settings that are not saved yet. */
    static async testMail(input: MailInput, to: string) {
        const transport = createSmtpTransport({
            host: input.MAIL_HOST, port: input.MAIL_PORT, encryption: input.MAIL_ENCRYPTION, username: input.MAIL_USERNAME, password: this.mailPassword(input),
        });
        try {
            await transport.sendMail({
                from: `"${input.MAIL_FROM_NAME}" <${input.MAIL_FROM_ADDRESS}>`, to,
                subject: 'Test email', text: 'Your mail server settings work. This is a test from the platform settings page.',
            });
        } catch (err: any) {
            throw new AppError(`The mail server did not accept the email: ${String(err?.message || 'unknown error').slice(0, 200)}`, 400);
        } finally {
            transport.close();
        }
    }

    /** The typed password, or the saved one, which is never sent to another server or account than its own. */
    private static mailPassword(input: MailInput): string {
        if (input.password || !input.MAIL_USERNAME) return input.password;
        if (env.MAIL_PASSWORD && (input.MAIL_HOST !== env.MAIL_HOST || input.MAIL_USERNAME !== env.MAIL_USERNAME)) {
            throw AppError.badRequest('Enter the password again: the mail server or the username changed.');
        }
        return env.MAIL_PASSWORD;
    }

    static async saveSignup(input: z.infer<typeof signupSettingsSchema>, actorId: string) {
        if (input.SIGNUP_REQUIRE_PAYMENT && !(env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET)) {
            throw AppError.badRequest('Add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET on the server first. Without them nobody could pay, so new companies would stay locked.');
        }
        return this.saveOverrides(input, actorId, 'Signup settings changed');
    }

    static async saveData(input: z.infer<typeof dataSettingsSchema>, actorId: string) {
        return this.saveOverrides(input, actorId, 'Data retention changed');
    }

    /** `ip`: the address the change comes from. Rules that would shut it out are refused. */
    static async saveIpRules(input: IIpRules, actorId: string, ip: string) {
        if (input.superAdminAllow.length && !ipMatcher(input.superAdminAllow.map((r) => r.ip))(ip)) {
            throw AppError.badRequest(`Add your own address (${ip}) to the allowed list first, or you would lock yourself out.`);
        }
        if (ipMatcher(input.block.map((r) => r.ip))(ip)) {
            throw AppError.badRequest(`Your own address (${ip}) is on the blocked list. Remove it, or you would lock yourself out.`);
        }
        await this.ensureDocument();
        await PlatformSettings.updateOne({ _id: PLATFORM_SETTINGS_ID }, { $set: { ipRules: input, updatedBy: actorId } });
        this.audit(AuditAction.IP_RULES_CHANGED, actorId, 'IP rules changed', { ...input });
        return this.get();
    }

    private static async saveOverrides(input: Record<string, unknown>, actorId: string, description: string) {
        await this.ensureDocument();
        await PlatformSettings.updateOne(
            { _id: PLATFORM_SETTINGS_ID },
            { $set: { ...Object.fromEntries(Object.entries(input).map(([k, v]) => [`overrides.${k}`, v])), updatedBy: actorId } }
        );
        this.audit(AuditAction.PLATFORM_SETTINGS_UPDATED, actorId, description, { ...input });
        return this.get();
    }

    static async saveMaintenance(input: z.infer<typeof maintenanceSchema>, actorId: string) {
        const until = input.until ? new Date(input.until) : null;
        if (input.enabled && until && until <= new Date()) throw AppError.badRequest('The expected end must be in the future.');
        await this.ensureDocument();
        await PlatformSettings.updateOne(
            { _id: PLATFORM_SETTINGS_ID },
            { $set: { maintenance: { enabled: input.enabled, message: input.message, until }, updatedBy: actorId } }
        );
        this.audit(AuditAction.MAINTENANCE_MODE_CHANGED, actorId, `Maintenance mode turned ${input.enabled ? 'on' : 'off'}`, { ...input });
        return this.get();
    }

    /** Takes the next invoice number, or null when no series was set up by `paidAt`. No number is given out twice. */
    static async takeInvoiceNumber(paidAt: Date): Promise<string | null> {
        if (mongoose.connection.readyState !== 1) return null;
        const doc = await PlatformSettings.findOneAndUpdate(
            { _id: PLATFORM_SETTINGS_ID, 'invoiceSeries.startedAt': { $lte: paidAt } },
            { $inc: { 'invoiceSeries.next': 1 } },
            { returnDocument: 'before' }
        ).lean();
        return doc?.invoiceSeries ? formatNumber(doc.invoiceSeries.prefix, doc.invoiceSeries.next) : null;
    }

    private static async ensureDocument() {
        try {
            await PlatformSettings.updateOne(
                { _id: PLATFORM_SETTINGS_ID },
                { $setOnInsert: { overrides: {} } },
                { upsert: true, setDefaultsOnInsert: true }
            );
        } catch (err: any) {
            if (err?.code !== 11000) throw err; // another server created it at the same moment
        }
    }

    private static audit(action: AuditAction, actorId: string, description: string, metadata: Record<string, unknown>) {
        Promise.resolve(AuditLogService.log({ action, actorId, success: true, description, metadata })).catch(() => {});
    }
}
