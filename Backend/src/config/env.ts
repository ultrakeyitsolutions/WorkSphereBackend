import dotenv from 'dotenv';

// Load environment variables
dotenv.config();

const requiredEnv = [
    'MONGODB_URI',
    'JWT_ACCESS_SECRET',
    'JWT_REFRESH_SECRET',
];

const isTest = process.env.NODE_ENV === 'test';

// Check required environment variables
for (const key of requiredEnv) {
    if (!isTest && !process.env[key]) {
        throw new Error(`Configuration Error: Environment variable "${key}" is required but not defined.`);
    }
}

const wholeDays = (value: string | undefined, fallback: number): number => {
    const n = Number(value);
    return value?.trim() && Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
};

export const env = {
    NODE_ENV: process.env.NODE_ENV || 'development',
    PORT: parseInt(process.env.PORT || '5000', 10),
    // Where the API is reached from the internet: login providers and other tools are told this address.
    API_PUBLIC_URL: (process.env.API_PUBLIC_URL || (process.env.NODE_ENV === 'production'
        ? `${(process.env.APP_URL || 'https://uworksphere.com').replace(/\/+$/, '')}/api`
        : `http://localhost:${process.env.PORT || 5000}/api`)).replace(/\/+$/, ''),
    APP_URL: (process.env.APP_URL || 'https://uworksphere.com').replace(/\/+$/, ''),

    // Per-company subdomains ({slug}.uworksphere.com). Turn on ONLY after wildcard DNS
    // (*.uworksphere.com), wildcard TLS and the web server are set up — otherwise
    // invite links fail with DNS_PROBE_FINISHED_NXDOMAIN.
    TENANT_SUBDOMAINS_ENABLED: (process.env.TENANT_SUBDOMAINS_ENABLED || 'false').toLowerCase() === 'true',

    // Permission correction switches: comma-separated rule names, empty = all off.
    // See modules/access-control/access-rules.ts and docs/ACCESS_CONTROL_BASELINE.md.
    ACCESS_RULES_ENFORCED: process.env.ACCESS_RULES_ENFORCED || '',
    ACCESS_RULES_SHADOW: process.env.ACCESS_RULES_SHADOW || '',
    // PR 10: per-organization modes for the rules that support them (pilot rollout), e.g.
    // "company-member-permissions:enforce:<companyId>|<companyId>;entitlement-resolution:shadow:<companyId>".
    ACCESS_RULES_COMPANY_MODES: process.env.ACCESS_RULES_COMPANY_MODES || '',
    // PR 10: feature keys whose legacy (partial-text) plan decision is kept while rule
    // entitlement-resolution is enforced, until the commercial decision is made. Comma-separated.
    // Unset: USER_REVIEW_LINKS. Set to "none" to apply exact matching to every key.
    ENTITLEMENT_PRESERVED_LEGACY_KEYS: process.env.ENTITLEMENT_PRESERVED_LEGACY_KEYS ?? 'USER_REVIEW_LINKS',
    // PR 11: the unified access snapshot on GET /module-access/me (off | shadow | enforce).
    // Independent of the rules above. Unset or unknown: off (the response is unchanged).
    ACCESS_SNAPSHOT_MODE: process.env.ACCESS_SNAPSHOT_MODE || '',
    // ORG 1: the organization foundation (read-only Department APIs and screens).
    // off (default) | pilot (only ORGANIZATION_FOUNDATION_COMPANIES) | on | plan (companies whose plan includes ORGANIZATION_MANAGEMENT). Unknown: off.
    ORGANIZATION_FOUNDATION_MODE: process.env.ORGANIZATION_FOUNDATION_MODE || '',
    // Company ids for pilot mode, separated by | or ,
    ORGANIZATION_FOUNDATION_COMPANIES: process.env.ORGANIZATION_FOUNDATION_COMPANIES || '',

    MONGODB_URI: (process.env.MONGODB_URI || 'mongodb://localhost:27017/worksphere_test') as string,
    JWT_ACCESS_SECRET: (process.env.JWT_ACCESS_SECRET || 'test_access_secret_1234567890') as string,
    JWT_REFRESH_SECRET: (process.env.JWT_REFRESH_SECRET || 'test_refresh_secret_1234567890') as string,
    CORS_ORIGIN: process.env.CORS_ORIGIN || 'http://localhost:3000',

    // ── Reverse Proxy & Rate Limiting ─────────────────────────────────────────
    TRUST_PROXY: process.env.TRUST_PROXY || '1',
    RATE_LIMIT_WINDOW_MS: parseInt(process.env.RATE_LIMIT_WINDOW_MS || '900000', 10), // 15 mins default
    RATE_LIMIT_MAX_AUTH: parseInt(process.env.RATE_LIMIT_MAX_AUTH || '1500', 10),      // 1500 req/15min (~100 req/min)
    RATE_LIMIT_MAX_UNAUTH: parseInt(process.env.RATE_LIMIT_MAX_UNAUTH || '200', 10),  // 200 req/15min for unauthenticated IP

    // Product name and support address shown to people. Empty: the built-in name and address.
    APP_NAME: (process.env.APP_NAME || '').trim() as string,
    SUPPORT_EMAIL: (process.env.SUPPORT_EMAIL || '').trim() as string,

    // Failed sign-ins for one email before it is locked, and for how long.
    LOGIN_MAX_FAILED_ATTEMPTS: Math.max(1, Number(process.env.LOGIN_MAX_FAILED_ATTEMPTS) || 5),
    LOGIN_LOCKOUT_MINUTES: Math.max(1, Number(process.env.LOGIN_LOCKOUT_MINUTES) || 15),

    // Days of access after a plan ends, and unpaid days after that until the company is suspended (0 = never).
    SUBSCRIPTION_GRACE_DAYS: wholeDays(process.env.SUBSCRIPTION_GRACE_DAYS, 3),
    SUBSCRIPTION_AUTO_SUSPEND_DAYS: wholeDays(process.env.SUBSCRIPTION_AUTO_SUSPEND_DAYS, 0),
    // Days after a company is deleted until its data is erased for good (0 = never).
    COMPANY_PURGE_AFTER_DAYS: wholeDays(process.env.COMPANY_PURGE_AFTER_DAYS, 0),

    // ── Mail ─────────────────────────────────────────────────────────────────
    MAIL_DRIVER: (process.env.MAIL_DRIVER || 'smtp') as string,
    MAIL_HOST: (process.env.MAIL_HOST || 'smtp.mailtrap.io') as string,
    MAIL_PORT: parseInt(process.env.MAIL_PORT || '587', 10),
    MAIL_USERNAME: (process.env.MAIL_USERNAME || '') as string,
    MAIL_PASSWORD: (process.env.MAIL_PASSWORD || '') as string,
    MAIL_ENCRYPTION: (process.env.MAIL_ENCRYPTION || 'tls') as string,   // 'tls' | 'ssl' | 'none'
    MAIL_FROM_ADDRESS: (process.env.MAIL_FROM_ADDRESS || 'noreply@worksphere.com') as string,
    MAIL_FROM_NAME: (process.env.MAIL_FROM_NAME || 'WorkSphere') as string,

    // Invitation token TTL (days)
    INVITATION_EXPIRES_DAYS: parseInt(process.env.INVITATION_EXPIRES_DAYS || '7', 10),

    // Invitation background email queue
    INVITATION_EMAIL_CONCURRENCY: parseInt(process.env.INVITATION_EMAIL_CONCURRENCY || '5', 10),
    INVITATION_EMAIL_MAX_ATTEMPTS: parseInt(process.env.INVITATION_EMAIL_MAX_ATTEMPTS || '5', 10),
    INVITATION_EMAIL_BASE_BACKOFF_MS: parseInt(process.env.INVITATION_EMAIL_BASE_BACKOFF_MS || '5000', 10),
    INVITATION_MEMBER_CONCURRENCY: parseInt(process.env.INVITATION_MEMBER_CONCURRENCY || '10', 10),

    // ── MFA ──────────────────────────────────────────────────────────────────
    // 32-byte hex key for AES-256-GCM encryption of TOTP secrets.
    // Generate with: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
    MFA_ENCRYPTION_KEY: (process.env.MFA_ENCRYPTION_KEY || '') as string,

    // ── Global Storage (Fallback for development/test) ────────────────────────
    BUNNY_STORAGE_ZONE: (process.env.BUNNY_STORAGE_ZONE || '') as string,
    BUNNY_STORAGE_ACCESS_KEY: (process.env.BUNNY_STORAGE_ACCESS_KEY || '') as string,
    BUNNY_STORAGE_REGION: (process.env.BUNNY_STORAGE_REGION || '') as string,
    BUNNY_PULL_ZONE_URL: (process.env.BUNNY_PULL_ZONE_URL || '') as string,
    BUNNY_STORAGE_BASE_PATH: (process.env.BUNNY_STORAGE_BASE_PATH || 'worksphere') as string,

    // ── Google Calendar & Meet OAuth ─────────────────────────────────────────
    GOOGLE_CLIENT_ID: (process.env.GOOGLE_CLIENT_ID || '') as string,
    GOOGLE_CLIENT_SECRET: (process.env.GOOGLE_CLIENT_SECRET || '') as string,
    GOOGLE_REDIRECT_URI: (process.env.GOOGLE_REDIRECT_URI || '') as string,

    // ── Impersonation ────────────────────────────────────────────────────────
    IMPERSONATION_SESSION_TTL_MINUTES: parseInt(process.env.IMPERSONATION_SESSION_TTL_MINUTES || '30', 10),

    // ── Microsoft 365 & Teams OAuth ──────────────────────────────────────────
    MS_CLIENT_ID: (process.env.MS_CLIENT_ID || '') as string,
    MS_CLIENT_SECRET: (process.env.MS_CLIENT_SECRET || '') as string,
    MS_REDIRECT_URI: (process.env.MS_REDIRECT_URI || '') as string,

    // ── Redis (optional — used for search caching) ────────────────────────────
    // Provide either REDIS_URL (preferred) or REDIS_HOST + REDIS_PORT.
    // If neither is set the cache layer will be silently disabled.
    REDIS_URL: (process.env.REDIS_URL || '') as string,
    REDIS_HOST: (process.env.REDIS_HOST || '127.0.0.1') as string,
    REDIS_PORT: parseInt(process.env.REDIS_PORT || '6379', 10),
    REDIS_PASSWORD: (process.env.REDIS_PASSWORD || '') as string,

    // ── Payment Gateway (Razorpay) ───────────────────────────────────────────
    RAZORPAY_KEY_ID: (process.env.RAZORPAY_KEY_ID || '') as string,
    RAZORPAY_KEY_SECRET: (process.env.RAZORPAY_KEY_SECRET || '') as string,
    RAZORPAY_WEBHOOK_SECRET: (process.env.RAZORPAY_WEBHOOK_SECRET || '') as string,
    PAYMENT_GATEWAY_PROVIDER: (process.env.PAYMENT_GATEWAY_PROVIDER || 'RAZORPAY') as string,
    // Off until Razorpay has activated "Recurring Payments" on the account (see autopay.service.ts).
    RAZORPAY_AUTOPAY_ENABLED: process.env.RAZORPAY_AUTOPAY_ENABLED === 'true',

    // Two-factor for the superadmin area. The accounts there reach every company, so it is on by default.
    SUPER_ADMIN_MFA_REQUIRED: process.env.SUPER_ADMIN_MFA_REQUIRED !== 'false',
    // Way back in when the IP rules on the settings page lock everyone out: ignores all of them.
    IP_RULES_DISABLED: process.env.IP_RULES_DISABLED === 'true',

    // Public signup: OPEN, APPROVAL (a superadmin approves each company) or CLOSED.
    SIGNUP_MODE: (['OPEN', 'APPROVAL', 'CLOSED'].includes(process.env.SIGNUP_MODE || '') ? process.env.SIGNUP_MODE : 'OPEN') as 'OPEN' | 'APPROVAL' | 'CLOSED',
    SIGNUP_VERIFY_EMAIL: process.env.SIGNUP_VERIFY_EMAIL === 'true',
    // A company that picks a paid plan pays before it can start. Off: it starts now and pays within the plan's
    // free days, or within SIGNUP_PAY_LATER_DAYS when the plan has none of its own.
    SIGNUP_REQUIRE_PAYMENT: process.env.SIGNUP_REQUIRE_PAYMENT === 'true',
    SIGNUP_PAY_LATER_DAYS: Math.min(90, Math.max(1, wholeDays(process.env.SIGNUP_PAY_LATER_DAYS, 7))),

    // Audit log entries older than this are deleted. 0 keeps them forever.
    AUDIT_LOG_RETENTION_DAYS: Math.max(0, Number(process.env.AUDIT_LOG_RETENTION_DAYS) || 0),

    // Lets the backup job report its result (POST /api/public/backup-reports). Off while empty.
    BACKUP_REPORT_TOKEN: (process.env.BACKUP_REPORT_TOKEN || '').trim() as string,

    // ── Invoice seller details (see invoice-tax.ts) ──────────────────────────
    BILLING_SELLER_NAME: (process.env.BILLING_SELLER_NAME || 'WorkSphere') as string,
    BILLING_SELLER_ADDRESS: (process.env.BILLING_SELLER_ADDRESS || '') as string,
    BILLING_GSTIN: (process.env.BILLING_GSTIN || '').trim().toUpperCase() as string,
    BILLING_GST_RATE: Number(process.env.BILLING_GST_RATE) || 0,
};


/**
 * Warn loudly at startup when production runs with secrets that look like the
 * example values. A guessable JWT secret lets anyone sign their own
 * SUPER_ADMIN token; a guessable Razorpay webhook secret lets anyone fake a
 * payment. Set STRICT_SECRETS=true to refuse to start instead of warning.
 */
function checkProductionSecrets(): void {
    if (env.NODE_ENV !== 'production') return;
    const looksWeak = (v: string, minLength: number) =>
        !v || v.length < minLength || /^(your|change|replace|example|secret|test|placeholder)/i.test(v);
    const problems: string[] = [];
    if (looksWeak(env.JWT_ACCESS_SECRET, 32)) problems.push('JWT_ACCESS_SECRET');
    if (looksWeak(env.JWT_REFRESH_SECRET, 32)) problems.push('JWT_REFRESH_SECRET');
    if (env.JWT_ACCESS_SECRET && env.JWT_ACCESS_SECRET === env.JWT_REFRESH_SECRET) {
        problems.push('JWT_REFRESH_SECRET (same as JWT_ACCESS_SECRET)');
    }
    if (env.RAZORPAY_WEBHOOK_SECRET && looksWeak(env.RAZORPAY_WEBHOOK_SECRET, 12)) {
        problems.push('RAZORPAY_WEBHOOK_SECRET');
    }
    if (problems.length === 0) return;
    const message =
        `[Security] Weak or example secrets in production: ${problems.join(', ')}. ` +
        `Generate new ones with: node -e "console.log(require('crypto').randomBytes(64).toString('hex'))" ` +
        `(the Razorpay webhook secret comes from the Razorpay dashboard).`;
    if (process.env.STRICT_SECRETS === 'true') throw new Error(message);
    console.error('\n' + '!'.repeat(80) + '\n' + message + '\n' + '!'.repeat(80) + '\n');
}

checkProductionSecrets();
