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

export const env = {
    NODE_ENV: process.env.NODE_ENV || 'development',
    PORT: parseInt(process.env.PORT || '5000', 10),
    APP_URL: (process.env.APP_URL || 'https://uworksphere.com').replace(/\/+$/, ''),

    // Per-company subdomains ({slug}.uworksphere.com). Turn on ONLY after wildcard DNS
    // (*.uworksphere.com), wildcard TLS and the web server are set up — otherwise
    // invite links fail with DNS_PROBE_FINISHED_NXDOMAIN.
    TENANT_SUBDOMAINS_ENABLED: (process.env.TENANT_SUBDOMAINS_ENABLED || 'false').toLowerCase() === 'true',

    MONGODB_URI: (process.env.MONGODB_URI || 'mongodb://localhost:27017/worksphere_test') as string,
    JWT_ACCESS_SECRET: (process.env.JWT_ACCESS_SECRET || 'test_access_secret_1234567890') as string,
    JWT_REFRESH_SECRET: (process.env.JWT_REFRESH_SECRET || 'test_refresh_secret_1234567890') as string,
    CORS_ORIGIN: process.env.CORS_ORIGIN || 'http://localhost:3000',

    // ── Reverse Proxy & Rate Limiting ─────────────────────────────────────────
    TRUST_PROXY: process.env.TRUST_PROXY || '1',
    RATE_LIMIT_WINDOW_MS: parseInt(process.env.RATE_LIMIT_WINDOW_MS || '900000', 10), // 15 mins default
    RATE_LIMIT_MAX_AUTH: parseInt(process.env.RATE_LIMIT_MAX_AUTH || '1500', 10),      // 1500 req/15min (~100 req/min)
    RATE_LIMIT_MAX_UNAUTH: parseInt(process.env.RATE_LIMIT_MAX_UNAUTH || '200', 10),  // 200 req/15min for unauthenticated IP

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
