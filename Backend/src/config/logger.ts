/**
 * Application logger (pino) + Better Stack.
 *
 * - Always writes to stdout, as before.
 * - When BETTERSTACK_SOURCE_TOKEN is set, also ships logs to Better Stack from
 *   a background worker thread (batched), so requests never wait on it.
 * - Secrets are removed before anything leaves the process: passwords, tokens,
 *   OTPs, auth headers, cookies, card numbers. Request bodies are never logged.
 */
import pino, { Logger } from 'pino';
import { format } from 'util';

const isTest = process.env.NODE_ENV === 'test' || !!process.env.VITEST;
const sourceToken = process.env.BETTERSTACK_SOURCE_TOKEN?.trim();
const endpoint = process.env.BETTERSTACK_INGEST_HOST?.trim();
export const betterStackEnabled = !!sourceToken && !isTest;

const level = isTest ? 'silent' : process.env.LOG_LEVEL || 'info';

/** Field names whose values are never logged, at any depth pino checks. */
const SECRET_KEYS = [
    'password', 'newPassword', 'currentPassword', 'oldPassword', 'confirmPassword',
    'token', 'accessToken', 'refreshToken', 'idToken', 'resetToken',
    'otp', 'mfaCode', 'verificationCode', 'recoveryCode', 'secret', 'apiKey', 'authorization', 'cookie',
    'cardNumber', 'cvv',
];
const redact = {
    paths: [
        ...SECRET_KEYS,
        ...SECRET_KEYS.map((k) => `*.${k}`),
        'req.headers.authorization',
        'req.headers.cookie',
        "req.headers['x-razorpay-signature']",
        'res.headers["set-cookie"]',
    ],
    censor: '[REDACTED]',
};

const base = { service: 'worksphere-backend', environment: process.env.SENTRY_ENVIRONMENT || process.env.NODE_ENV || 'development' };

const betterStackTarget = (): pino.TransportTargetOptions => ({
    target: '@logtail/pino',
    level: 'info',
    options: { sourceToken, ...(endpoint ? { options: { endpoint } } : {}) },
});

const build = (): Logger => {
    if (!betterStackEnabled) return pino({ level, base, redact });
    try {
        return pino(
            { level, base, redact },
            pino.transport({ targets: [{ target: 'pino/file', level, options: { destination: 1 } }, betterStackTarget()] })
        );
    } catch {
        // Transport could not start: keep logging locally, never crash.
        return pino({ level, base, redact });
    }
};

/** Shared logger: stdout + Better Stack (when configured). */
export const logger: Logger = build();

/**
 * Removes secrets from free text (console messages, error messages):
 * bearer tokens, JWTs, password/token/otp values, card numbers.
 */
export const scrubText = (text: string): string =>
    text
        .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
        .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, '[JWT]')
        .replace(/(["']?(?:password|passwd|pwd|token|refreshToken|accessToken|otp|secret|apiKey|api_key)["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,&}]+)/gi, '$1[REDACTED]')
        .replace(/([?&](?:token|code|otp)=)[^&\s]+/gi, '$1[REDACTED]')
        .replace(/\b(?:\d[ -]?){13,19}\b/g, '[CARD]')
        // Emails stay recognisable for debugging but not readable: r***@acme.in
        .replace(/\b([A-Za-z0-9])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g, '$1***@$2');

let consoleBridgeInstalled = false;

/**
 * Sends existing console.error / console.warn calls (there are hundreds) to
 * Better Stack too, scrubbed, without changing what they print locally.
 */
export function installConsoleBridge(): void {
    if (!betterStackEnabled || consoleBridgeInstalled) return;
    consoleBridgeInstalled = true;

    let remote: Logger;
    try {
        // Better Stack only: stdout already gets the original console output.
        remote = pino({ level: 'warn', base: { ...base, source: 'console' } }, pino.transport({ targets: [betterStackTarget()] }));
    } catch {
        return;
    }

    const toText = (args: unknown[]) =>
        scrubText(
            format(
                ...args.map((a) => (a instanceof Error ? `${a.name}: ${a.message}${a.stack ? `\n${a.stack}` : ''}` : a))
            )
        ).slice(0, 8000);

    const originalError = console.error.bind(console);
    const originalWarn = console.warn.bind(console);
    console.error = (...args: unknown[]) => {
        originalError(...args);
        try { remote.error(toText(args)); } catch { /* ignore */ }
    };
    console.warn = (...args: unknown[]) => {
        originalWarn(...args);
        try { remote.warn(toText(args)); } catch { /* ignore */ }
    };
}
