/**
 * No route without a check: every address answers 401 or 403 to someone who is not signed in,
 * except the public ones listed here. A new route that forgets its guard fails this test; a new
 * public route has to be added to the list on purpose.
 */
import path from 'path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));
import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';
import { readRoutes, RouteEntry } from './helpers/route-map';

/** Sign-in, sign-up, recovery, invitation links and public branding: used before signing in. */
const PUBLIC = [
    'GET /health',
    'POST /auth/register', 'POST /auth/login', 'POST /auth/refresh', 'POST /auth/forgot-password', 'POST /auth/reset-password',
    'POST /auth/mfa/verify', 'POST /auth/mfa/recovery',
    'POST /v1/public/account-recovery-requests', 'GET /v1/public/account-recovery-requests/:requestId/status',
    'POST /v1/public/account-recovery-requests/:requestId/complete',
    'GET /v1/invitations/validate', 'POST /v1/invitations/accept', 'POST /v1/invitations/register',
    'GET /v1/public/companies/subdomain-availability', 'GET /v1/public/companies/plans', 'POST /v1/public/companies/register',
    'GET /v1/public/companies/signup-status', 'POST /v1/public/companies/email-code',
    'POST /auth/sso/start', 'POST /auth/sso/exchange', 'GET /auth/sso/oidc/callback', 'POST /auth/sso/saml/callback',
    'GET /public/legal', 'GET /public/legal/:kind', 'POST /public/contact',
    'POST /public/backup-reports', // checks its own token, for the backup job
    'GET /v1/public/branding', 'GET /v1/public/branding/resolve', 'GET /v1/public/tenant',
];
const name = (route: RouteEntry) => `${route.method.toUpperCase()} ${route.path}`;

describe('route coverage', () => {
    let f: AccessFixture;
    beforeAll(async () => { f = await createAccessFixture(); }, DATABASE_START_TIMEOUT_MS);
    afterAll(async () => { await f?.stop(); }, 60_000);

    it('refuses every route without a sign-in, except the public list', async () => {
        const all = readRoutes(path.resolve('src/routes/index.ts'));
        const publicSources = new Set(all.filter((route) => PUBLIC.includes(name(route))).map((route) => route.source));
        const seen = new Set<string>();
        // One address per route in the source; the same router mounted twice answers alike.
        const routes = all.filter((route) => !publicSources.has(route.source) && !seen.has(route.source) && seen.add(route.source));
        expect(routes.length).toBeGreaterThan(800);
        const server = f.app.listen(0);
        const open: string[] = [];
        try {
            const queue = [...routes];
            await Promise.all(Array.from({ length: 8 }, async () => {
                for (let route = queue.shift(); route; route = queue.shift()) {
                    const url = `/api${route.path.replace(/:[A-Za-z]+\??/g, '0'.repeat(24))}`;
                    const res = await (request(server) as any)[route.method](url);
                    if (![401, 403].includes(res.status)) open.push(`${name(route)} (${route.source}) → ${res.status}`);
                }
            }));
        } finally {
            server.close();
        }
        expect(open).toEqual([]);
    }, 120_000);
});
