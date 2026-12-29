/**
 * ORG 12.1A: isolation preload for every process of the isolated environment (orchestrator, seed,
 * backend, Next.js). Loaded with `node --require` BEFORE any application module, so it decides what
 * the application sees:
 *
 *   1. Fail fast: refuses to start unless ISOLATED_ENVIRONMENT=true, and when any configuration names a
 *      service that is not on this machine (hosted MongoDB, Redis, SMTP, payment, monitoring, analytics)
 *      or carries a credential for one.
 *   2. `dotenv` is replaced by a no-op: Backend/.env is never read.
 *   3. Every TCP connection that leaves the loopback interface is refused (and logged).
 *   4. `fetch` to another host is refused, except the payment provider and push delivery, which are
 *      answered by local mocks and recorded in ISOLATED_OUTBOX (JSON lines).
 *   5. nodemailer never sends: every message is recorded in the outbox.
 *   6. Servers listen on 127.0.0.1 only.
 */
'use strict';
const fs = require('fs');
const net = require('net');
const http = require('http');
const Module = require('module');

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost', '::ffff:127.0.0.1']);
const role = process.env.ISOLATED_ROLE || 'process';
const outbox = process.env.ISOLATED_OUTBOX || '';
const blockedLog = process.env.ISOLATED_BLOCKED_LOG || '';

function record(file, entry) {
    if (!file) return;
    try { fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), role, ...entry }) + '\n'); } catch { /* best effort */ }
}
function refuse(reason) {
    console.error(`[isolated] Refusing to start (${role}): ${reason}`);
    process.exit(78);
}

// ── 1. Fail fast ─────────────────────────────────────────────────────────────
if (process.env.ISOLATED_ENVIRONMENT !== 'true') refuse('ISOLATED_ENVIRONMENT is not "true"');
const hostOf = (value) => {
    const m = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?(\[[^\]]+\]|[^/:?#,]+)/i.exec(String(value).trim());
    return m ? m[1].replace(/^\[|\]$/g, '').toLowerCase() : null;
};
// Keys that must be empty: credentials or endpoints of real outside services.
const MUST_BE_EMPTY = /^(SENTRY_DSN|NEXT_PUBLIC_SENTRY_DSN|SENTRY_AUTH_TOKEN|POSTHOG_API_KEY|NEXT_PUBLIC_POSTHOG_KEY|BETTERSTACK_.*|LOGTAIL_.*|MAIL_PASSWORD|MAIL_USERNAME|SMTP_.*|SENDGRID_.*|RESEND_.*|BREVO_.*|BUNNY_STORAGE_ACCESS_KEY|AWS_SECRET_ACCESS_KEY|AWS_ACCESS_KEY_ID|CLOUDINARY_.*|GOOGLE_CLIENT_SECRET|MS_CLIENT_SECRET|FIREBASE_.*|EXPO_ACCESS_TOKEN|TWILIO_.*|STRIPE_.*|REDIS_PASSWORD|REDIS_USERNAME|REDIS_API_KEY)$/;
for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || value === '') continue;
    if (MUST_BE_EMPTY.test(key)) refuse(`${key} is set (external service credential or endpoint)`);
    if (/^(PATH|Path|PATHEXT|COMSPEC|ComSpec|PSModulePath|windir|SystemRoot|TEMP|TMP|APPDATA|LOCALAPPDATA|USERPROFILE|HOMEPATH|HOMEDRIVE|ProgramData|ProgramFiles.*|CommonProgram.*|NODE_OPTIONS|npm_.*|INIT_CWD|OneDrive.*)$/i.test(key)) continue;
    const host = hostOf(value);
    if (host && !LOOPBACK.has(host)) refuse(`${key} points at ${host}, which is not this machine`);
    if (/mongodb\+srv:|rediss:|\.mongodb\.net|redis-cloud|redislabs|upstash/i.test(value)) refuse(`${key} names a hosted service`);
}
if (/^(smtp|sendmail|ses)$/i.test(process.env.MAIL_DRIVER || '')) refuse(`MAIL_DRIVER=${process.env.MAIL_DRIVER} would send real email`);
if (process.env.MONGODB_URI && hostOf(process.env.MONGODB_URI) && !LOOPBACK.has(hostOf(process.env.MONGODB_URI))) refuse('MONGODB_URI is not local');

// ── 2. dotenv is a no-op ─────────────────────────────────────────────────────
const dotenvStub = { config: () => ({ parsed: {} }), configDotenv: () => ({ parsed: {} }), parse: () => ({}), populate: () => ({}) };
dotenvStub.default = dotenvStub;
const originalLoad = Module._load;
Module._load = function (request, _parent, _isMain) {
    if (request === 'dotenv' || request === 'dotenv/config') return dotenvStub;
    if (request === 'nodemailer') return mailStub();
    return originalLoad.apply(this, arguments);
};

// ── 3. No TCP connection leaves this machine ────────────────────────────────
const originalConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const host = typeof first === 'object' && first !== null
        ? (first.path ? 'localhost' : String(first.host || 'localhost'))
        : (typeof args[1] === 'string' ? args[1] : 'localhost');
    if (!LOOPBACK.has(host.toLowerCase())) {
        record(blockedLog, { kind: 'tcp', host, port: typeof first === 'object' ? first?.port : first });
        process.nextTick(() => this.destroy(new Error(`[isolated] connection to ${host} blocked`)));
        return this;
    }
    return originalConnect.apply(this, args);
};

// ── 4. fetch: mocks for payment and push, refusal for everything else ──────
if (typeof globalThis.fetch === 'function') {
    const originalFetch = globalThis.fetch;
    let seq = 0;
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    globalThis.fetch = async function (input, init) {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        if (LOOPBACK.has(url.hostname.toLowerCase())) return originalFetch(input, init);
        let body = init && init.body;
        try { body = typeof body === 'string' ? JSON.parse(body) : body ? '[binary]' : null; } catch { /* keep text */ }
        if (url.hostname === 'api.razorpay.com') {
            record(outbox, { channel: 'payment', method: init?.method || 'GET', path: url.pathname, body });
            const id = `mock_${++seq}_${Date.now()}`;
            if (url.pathname.includes('/orders')) return json({ id: `order_${id}`, entity: 'order', amount: body?.amount ?? 0, currency: body?.currency ?? 'INR', status: 'created', receipt: body?.receipt ?? null, notes: body?.notes ?? {} });
            if (url.pathname.includes('/subscriptions')) return json({ id: `sub_${id}`, entity: 'subscription', status: 'created' });
            if (url.pathname.includes('/payments')) return json({ id: `pay_${id}`, entity: 'payment', status: 'captured' });
            return json({ id, mock: true });
        }
        if (url.hostname === 'exp.host') {
            record(outbox, { channel: 'push', path: url.pathname, body });
            const messages = Array.isArray(body) ? body : [body];
            return json({ data: messages.map(() => ({ status: 'ok', id: `mock-ticket-${++seq}` })) });
        }
        record(blockedLog, { kind: 'fetch', url: `${url.protocol}//${url.host}${url.pathname}` });
        throw new TypeError(`[isolated] fetch to ${url.host} blocked`);
    };
}

// ── 5. Mail is recorded, never sent ─────────────────────────────────────────
let mailModule = null;
function mailStub() {
    if (mailModule) return mailModule;
    const real = originalLoad('nodemailer', module, false);
    const createTransport = () => ({
        sendMail: async (message) => {
            record(outbox, { channel: 'email', to: message?.to, subject: message?.subject });
            return { messageId: `<mock-${Date.now()}@isolated.local>`, accepted: [].concat(message?.to || []), rejected: [], envelope: {}, response: 'recorded by the isolated environment' };
        },
        verify: async () => true,
        close: () => undefined,
        use: () => undefined,
        on: () => undefined,
    });
    mailModule = { ...real, createTransport, default: { ...real, createTransport } };
    return mailModule;
}

// ── 6. Listen on loopback only ──────────────────────────────────────────────
const originalListen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
    if (typeof args[0] === 'number' || (typeof args[0] === 'string' && /^\d+$/.test(args[0]))) {
        if (typeof args[1] !== 'string') args.splice(1, 0, '127.0.0.1');
        else if (!LOOPBACK.has(args[1])) args[1] = '127.0.0.1';
    } else if (args[0] && typeof args[0] === 'object' && !args[0].path) {
        args[0] = { ...args[0], host: LOOPBACK.has(String(args[0].host)) ? args[0].host : '127.0.0.1' };
    }
    return originalListen.apply(this, args);
};
void http;
