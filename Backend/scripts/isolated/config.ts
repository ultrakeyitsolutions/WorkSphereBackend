/**
 * ORG 12.1A: configuration of the isolated local environment.
 *
 * Every process gets an environment built HERE, from scratch: nothing is inherited from the shell
 * except what the operating system needs to run Node (PATH, SystemRoot, TEMP, ...). Backend/.env and
 * the web app's .env files are never read by the backend (dotenv is replaced in preload.cjs) and are
 * overridden for Next.js by explicit values. Nothing here changes permanent application defaults: the
 * rollout modes below exist only in these processes.
 */
import { randomBytes } from 'crypto';
import path from 'path';

export const BACKEND_DIR = path.resolve(__dirname, '..', '..');
export const WEB_DIR = path.resolve(BACKEND_DIR, '..', '..', 'WorkSphereFrontend', 'frontend-web');
export const STATE_DIR = path.join(BACKEND_DIR, '.isolated');
export const STATE_FILE = path.join(STATE_DIR, 'state.json');
export const PRELOAD = path.join(__dirname, 'preload.cjs');

export const PORTS = { mongo: 27517, redis: 6391, backend: 5510, web: 3100 } as const;
export const BACKEND_URL = `http://127.0.0.1:${PORTS.backend}`;
export const API_URL = `${BACKEND_URL}/api`;
export const WEB_URL = `http://127.0.0.1:${PORTS.web}`;

/** Fixed ids, so the rollout configuration can name the companies before they are seeded. */
export const IDS = {
    companyA: '6a1200000000000000000a01',
    companyB: '6a1200000000000000000b01',
} as const;

/** Synthetic sign-in password for every seeded person (local only). */
export const PASSWORD = 'Isolated-Synthetic-Passw0rd!';

const SYSTEM_KEYS = /^(PATH|Path|PATHEXT|SystemRoot|SYSTEMROOT|windir|WINDIR|COMSPEC|ComSpec|TEMP|TMP|APPDATA|LOCALAPPDATA|USERPROFILE|HOMEDRIVE|HOMEPATH|ProgramData|ProgramFiles|ProgramFiles\(x86\)|ProgramW6432|CommonProgramFiles|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|OS|USERNAME|COMPUTERNAME)$/;

export function systemEnv(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && SYSTEM_KEYS.test(k)) out[k] = v;
    return out;
}

export interface Secrets { jwtAccess: string; jwtRefresh: string; mfaKey: string }
export const newSecrets = (): Secrets => ({ jwtAccess: randomBytes(32).toString('hex'), jwtRefresh: randomBytes(32).toString('hex'), mfaKey: randomBytes(32).toString('hex') });

/** Shared by the orchestrator, the seed and the backend. */
export function backendEnv(mongoUri: string, secrets: Secrets, overrides: Record<string, string> = {}): Record<string, string> {
    const a = IDS.companyA;
    return {
        ...systemEnv(),
        ISOLATED_ENVIRONMENT: 'true',
        ISOLATED_OUTBOX: path.join(STATE_DIR, 'outbox.jsonl'),
        ISOLATED_BLOCKED_LOG: path.join(STATE_DIR, 'blocked.jsonl'),
        NODE_ENV: 'development',
        PORT: String(PORTS.backend),
        MONGODB_URI: mongoUri,
        REDIS_URL: `redis://127.0.0.1:${PORTS.redis}`,
        JWT_ACCESS_SECRET: secrets.jwtAccess,
        JWT_REFRESH_SECRET: secrets.jwtRefresh,
        MFA_ENCRYPTION_KEY: secrets.mfaKey,
        CORS_ORIGIN: `${WEB_URL},http://localhost:${PORTS.web}`,
        APP_URL: WEB_URL,
        TRUST_PROXY: 'loopback',
        // Mail is recorded by preload.cjs; this driver alone would already only log.
        MAIL_DRIVER: 'log',
        MAIL_FROM_ADDRESS: 'noreply@isolated.local',
        MAIL_FROM_NAME: 'WorkSphere (isolated)',
        // Payment requests are answered by the mock in preload.cjs; these are not real keys.
        PAYMENT_GATEWAY_PROVIDER: 'RAZORPAY',
        RAZORPAY_KEY_ID: 'rzp_test_isolated_mock',
        RAZORPAY_KEY_SECRET: 'isolated-mock-secret',
        RAZORPAY_WEBHOOK_SECRET: 'isolated-mock-webhook-secret',
        // No background jobs (reminders, billing, purge, schedulers) in browser verification.
        RUN_JOBS: 'false',
        STRICT_SECRETS: 'false',
        SUPER_ADMIN_EMAIL: 'superadmin@isolated.local',
        SUPER_ADMIN_PASSWORD: PASSWORD,
        // The scripted super admin signs in without a second step.
        SUPER_ADMIN_MFA_REQUIRED: 'false',
        // Browser runs sign in many times from one address.
        RATE_LIMIT_MAX_AUTH: '100000',
        RATE_LIMIT_MAX_UNAUTH: '100000',
        RATE_LIMIT_LOGIN_FAILS_PER_IP: '1000',
        RATE_LIMIT_REFRESH_FAILS_PER_IP: '1000',
        LOGIN_MAX_FAILED_ATTEMPTS: '1000',
        // Organization rollout for this process only: company A is the pilot with every ORG rule
        // enforced; company B keeps the foundation off (scenario 48 and isolation checks).
        ORGANIZATION_FOUNDATION_MODE: 'pilot',
        ORGANIZATION_FOUNDATION_COMPANIES: a,
        ACCESS_RULES_COMPANY_MODES: `organization-permissions:enforce:${a};organization-delegation:enforce:${a};organization-approvals:enforce:${a}`,
        ACCESS_RULES_ENFORCED: 'project-write,task-write',
        ACCESS_RULES_SHADOW: '',
        ...overrides,
    };
}

export function webEnv(): Record<string, string> {
    return {
        ...systemEnv(),
        ISOLATED_ENVIRONMENT: 'true',
        ISOLATED_ROLE: 'web',
        ISOLATED_BLOCKED_LOG: path.join(STATE_DIR, 'blocked.jsonl'),
        NODE_OPTIONS: `--require "${PRELOAD.replace(/\\/g, "/")}"`,
        NEXT_TELEMETRY_DISABLED: '1',
        NEXT_DIST_DIR: '.next-isolated',
        // Explicit values win over the web app's .env files (Next.js never overrides a set variable).
        NEXT_PUBLIC_API_URL: API_URL,
        NEXT_PUBLIC_SOCKET_URL: BACKEND_URL,
        NEXT_PUBLIC_FRONTEND_URL: WEB_URL,
        NEXT_PUBLIC_TENANT_SUBDOMAINS_ENABLED: 'false',
        NEXT_PUBLIC_RAZORPAY_KEY_ID: 'rzp_test_isolated_mock',
        NEXT_PUBLIC_SENTRY_DSN: '',
        NEXT_PUBLIC_POSTHOG_KEY: '',
        NEXT_PUBLIC_POSTHOG_HOST: '',
        NEXT_PUBLIC_APP_ENV: 'isolated',
        SENTRY_AUTH_TOKEN: '',
    };
}
