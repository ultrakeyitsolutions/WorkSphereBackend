/** "MFA Verified" on a device is shown only when a code was really checked there. */
import request from 'supertest';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

// Never read the developer's .env from this test.
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture, PASSWORD } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

let fx: AccessFixture;
beforeAll(async () => { fx = await createAccessFixture(); }, DATABASE_START_TIMEOUT_MS);
afterAll(async () => { await fx?.stop(); });

it('password sign-ins, old wrong marks and real verifications', async () => {
    const { AuthSession } = await import('../src/modules/auth/session/auth-session.model');
    const { UserMfa } = await import('../src/modules/auth/mfa/mfa-record.model');
    const { SessionService } = await import('../src/modules/auth/session/session.service');
    const { SuperAdminSecurityService } = await import('../src/modules/super-admin/security/security.service');
    const { userId, email } = fx.actors.member;
    const marks = async () => (await SessionService.getUserSessions(userId)).map((s: any) => !!s.mfaVerifiedAt);

    const login = await request(fx.app).post('/api/auth/login').send({ email, password: PASSWORD });
    expect(login.status, JSON.stringify(login.body)).toBe(200);
    const saved: any = await AuthSession.findOne({ userId }).lean();
    expect(saved).toBeTruthy();
    expect(saved.mfaVerifiedAt).toBeNull();

    // Saved by an earlier version: marked, although two-factor is off.
    await AuthSession.updateOne({ _id: saved._id }, { $set: { mfaVerifiedAt: new Date(Date.now() - 60_000) } });
    expect(await marks()).toEqual([false]);

    // Two-factor turned on later does not make the old mark true; a code entered since then does.
    await UserMfa.create({ userId, secretEncrypted: 'x', enabledAt: new Date(Date.now() - 1000) } as any);
    expect(await marks()).toEqual([false]);
    await SessionService.createSession({ userId, refreshToken: 'another', mfaVerifiedAt: new Date() });
    expect((await marks()).sort()).toEqual([false, true]);

    const list = await SuperAdminSecurityService.listSessions({ page: 1, limit: 10, skip: 0, sortBy: 'createdAt', sortOrder: 'desc' } as any, { userId });
    expect(list.items.map((s: any) => !!s.mfaVerifiedAt).sort()).toEqual([false, true]);
}, 30_000);
