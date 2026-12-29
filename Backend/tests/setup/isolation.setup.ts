/**
 * ORG 12: isolation for every test file run through vitest.isolated.config.mts.
 *
 * Backend/.env names hosted services (MongoDB Atlas, Redis Cloud) and NODE_ENV=production.
 * The access and organization suites already mock `dotenv` and block outside connections, but
 * many older test files import src/config/env without doing so. This setup runs before each
 * test file and makes that impossible for all of them:
 *   1. `dotenv` is mocked: .env is never read.
 *   2. Configuration that could name a remote service is reset to loopback values.
 *   3. Every TCP connection that leaves this machine is refused (mail, storage, Redis,
 *      payments, databases), whatever the configuration says.
 */
import net from 'net';
import { vi } from 'vitest';

vi.mock('dotenv', () => {
    const config = () => ({ parsed: {} });
    return { default: { config }, config };
});

process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = process.env.MONGODB_URI?.startsWith('mongodb://127.0.0.1') ? process.env.MONGODB_URI : 'mongodb://127.0.0.1:1/isolated_placeholder';
delete process.env.REDIS_URL;
// Tests that cover it switch it on; the others sign in as a super admin without two-factor.
process.env.SUPER_ADMIN_MFA_REQUIRED = 'false';
process.env.REDIS_HOST = '127.0.0.1';
process.env.REDIS_PORT = '1';
process.env.JWT_ACCESS_SECRET ||= 'isolated-test-access-secret-0123456789';
process.env.JWT_REFRESH_SECRET ||= 'isolated-test-refresh-secret-0123456789';
for (const key of Object.keys(process.env)) {
    if (/^(SMTP_|RAZORPAY_|STRIPE_|CLOUDINARY_|AWS_|S3_|SENTRY_|LOGTAIL_|RESEND_|SENDGRID_|BREVO_|FIREBASE_|EXPO_)/.test(key)) delete process.env[key];
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);
const original = net.Socket.prototype.connect;
if (!(original as any).__isolated) {
    const guarded = function (this: net.Socket, ...args: any[]) {
        const first = Array.isArray(args[0]) ? args[0][0] : args[0];
        const host = typeof first === 'object' && first !== null
            ? first.path ? 'localhost' : first.host || 'localhost'
            : typeof args[1] === 'string' ? args[1] : 'localhost';
        if (!LOOPBACK.has(host)) {
            process.nextTick(() => this.destroy(new Error(`Outside connection to ${host} blocked by the isolated test setup`)));
            return this;
        }
        return original.apply(this, args as any);
    } as any;
    guarded.__isolated = true;
    net.Socket.prototype.connect = guarded;
}
