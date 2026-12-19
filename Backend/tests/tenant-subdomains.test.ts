import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import { Types } from 'mongoose';

// ── Turn the subdomain layer on for this suite ─────────────────────────────
vi.mock('../src/config/env', async (importOriginal) => {
    const actual: any = await importOriginal();
    return {
        ...actual,
        env: { ...actual.env, APP_URL: 'https://uworksphere.com', TENANT_SUBDOMAINS_ENABLED: true, NODE_ENV: 'test' },
    };
});

const tenants: Record<string, any> = {};
const wlPlan = vi.hoisted(() => ({ entitled: true }));
vi.mock('../src/modules/super-admin/white-label/white-label.entitlement', () => ({
    isWhiteLabelEntitled: vi.fn(async () => wlPlan.entitled),
}));
vi.mock('../src/services/tenant-resolver.service', () => ({
    TenantResolverService: {
        resolveBySlug: vi.fn(async (slug: string) => tenants[slug] ?? null),
        invalidate: vi.fn(),
    },
}));

vi.mock('../src/modules/users/user.model', () => {
    const User = { findById: vi.fn() };
    return { User, default: User };
});
vi.mock('../src/modules/super-admin/companies/company.model', () => {
    const Company = { findById: vi.fn(), findOne: vi.fn(), exists: vi.fn() };
    return { Company, default: Company };
});
vi.mock('../src/modules/companyadmin/invitations/company-member.model', () => {
    const M = { findOne: vi.fn() };
    return { CompanyMember: M, default: M };
});
vi.mock('../src/modules/super-admin/white-label/tenant-membership.model', () => {
    const M = { findOne: vi.fn().mockResolvedValue(null) };
    return { TenantMembership: M, default: M };
});
vi.mock('../src/modules/super-admin/white-label/white-label.model', () => {
    const W = { findOne: vi.fn() };
    return { WhiteLabelSettings: W, default: W };
});

import {
    validateSubdomain,
    suggestSubdomain,
    extractTenantSlugFromHost,
    extractTenantSlugFromRequest,
} from '../src/utils/tenant-url.util';
import { resolveTenantContext } from '../src/middleware/tenant.middleware';
import { authenticate } from '../src/middleware/auth.middleware';
import publicTenantRoutes from '../src/modules/super-admin/white-label/public-tenant.routes';
import { generateAccessToken } from '../src/utils/tokens';
import { User } from '../src/modules/users/user.model';
import { Company } from '../src/modules/super-admin/companies/company.model';
import CompanyMember from '../src/modules/companyadmin/invitations/company-member.model';
import { WhiteLabelSettings } from '../src/modules/super-admin/white-label/white-label.model';

const A = { companyId: new Types.ObjectId().toString(), tenantId: 't_a', slug: 'acme', name: 'Acme', status: 'ACTIVE' };
const B = { companyId: new Types.ObjectId().toString(), tenantId: 't_b', slug: 'beta', name: 'Beta', status: 'ACTIVE' };
const S = { companyId: new Types.ObjectId().toString(), tenantId: 't_s', slug: 'sleepy', name: 'Sleepy', status: 'SUSPENDED' };

function buildApp() {
    const app = express();
    app.use(express.json());
    const api = express.Router();
    api.use('/v1/public/tenant', publicTenantRoutes);
    api.get('/v1/secure', authenticate as any, (req: any, res) => res.json({ ok: true, companyId: req.user?.companyId }));
    app.use('/api', resolveTenantContext as any, api);
    return app;
}

const tokenFor = (companyId: string | undefined, role = 'EMPLOYEE', userId = new Types.ObjectId().toString()) =>
    generateAccessToken({ userId, email: 'u@x.com', role, companyId } as any);

function mockActiveUser(userId: string, companyId: string, role = 'EMPLOYEE') {
    vi.mocked(User.findById).mockReturnValue({
        populate: vi.fn().mockResolvedValue({
            _id: userId,
            companyId,
            isActive: true,
            status: 'ACTIVE',
            accountStatus: 'ACTIVE',
            role: { name: role },
        }),
    } as any);
    vi.mocked(Company.findById).mockResolvedValue({ _id: companyId, status: 'ACTIVE', isActive: true } as any);
}

beforeEach(() => {
    for (const k of Object.keys(tenants)) delete tenants[k];
    Object.assign(tenants, { acme: A, beta: B, sleepy: S });
    vi.mocked(CompanyMember.findOne).mockResolvedValue({ status: 'ACTIVE' } as any);
});

describe('subdomain rules', () => {
    it('accepts valid DNS labels', () => {
        expect(validateSubdomain('manohor')).toBeNull();
        expect(validateSubdomain('abc-tech-2')).toBeNull();
    });
    it.each([
        ['UPPER', 'lowercase'],
        ['-lead', 'hyphen'],
        ['trail-', 'hyphen'],
        ['a--b', 'consecutive'],
        ['ab', 'at least'],
        ['has_underscore', 'Only lowercase'],
        ['dot.name', 'Only lowercase'],
        ['admin', 'reserved'],
        ['www', 'reserved'],
        ['superadmin', 'reserved'],
        ['ftp', 'reserved'],
        ['x'.repeat(64), 'at most'],
    ])('rejects %s', (value, msg) => {
        expect(validateSubdomain(value)).toMatch(new RegExp(msg, 'i'));
    });
    it('suggests a valid subdomain from a company name', () => {
        expect(suggestSubdomain('Manohor Technologies')).toBe('manohor-technologies');
        expect(validateSubdomain(suggestSubdomain('Support'))).toBeNull(); // reserved name gets a suffix
        expect(validateSubdomain(suggestSubdomain('AB'))).toBeNull();
    });
});

describe('host parsing', () => {
    it('extracts only single-label company subdomains of the platform host', () => {
        expect(extractTenantSlugFromHost('manohor.uworksphere.com')).toBe('manohor');
        expect(extractTenantSlugFromHost('https://manohor.uworksphere.com:443/x')).toBe('manohor');
        expect(extractTenantSlugFromHost('uworksphere.com')).toBeNull();
        expect(extractTenantSlugFromHost('www.uworksphere.com')).toBeNull();
        expect(extractTenantSlugFromHost('a.b.uworksphere.com')).toBeNull();
        expect(extractTenantSlugFromHost('evil-uworksphere.com')).toBeNull();
        expect(extractTenantSlugFromHost('acme.uworksphere.com.evil.io')).toBeNull();
    });
    it('uses the first PRESENT header (Origin beats Host)', () => {
        // Page on the main site calling an API host that looks like a company → main site.
        expect(extractTenantSlugFromRequest({ headers: { origin: 'https://uworksphere.com', host: 'acme.uworksphere.com' } })).toBeNull();
        expect(extractTenantSlugFromRequest({ headers: { origin: 'https://acme.uworksphere.com', host: 'uworksphere.com' } })).toBe('acme');
        expect(extractTenantSlugFromRequest({ headers: { host: 'beta.uworksphere.com' } })).toBe('beta');
    });
});

describe('tenant gate', () => {
    const app = buildApp();

    it('main domain passes through', async () => {
        const res = await request(app).get('/api/v1/public/tenant').set('Host', 'uworksphere.com');
        expect(res.status).toBe(200);
        expect(res.body.data.status).toBe('MAIN');
    });

    it('unknown subdomain → 404 on APIs, but the public tenant endpoint answers NOT_FOUND', async () => {
        const api = await request(app).get('/api/v1/secure').set('Host', 'nobody.uworksphere.com');
        expect(api.status).toBe(404);
        expect(api.body.code).toBe('TENANT_NOT_FOUND');

        const pub = await request(app).get('/api/v1/public/tenant').set('Host', 'nobody.uworksphere.com');
        expect(pub.status).toBe(200);
        expect(pub.body.data.status).toBe('NOT_FOUND');
    });

    it('suspended company → 403 on APIs, public endpoint reports SUSPENDED without branding', async () => {
        const api = await request(app).get('/api/v1/secure').set('Host', 'sleepy.uworksphere.com');
        expect(api.status).toBe(403);
        expect(api.body.code).toBe('TENANT_SUSPENDED');

        const pub = await request(app).get('/api/v1/public/tenant').set('Host', 'sleepy.uworksphere.com');
        expect(pub.body.data.status).toBe('SUSPENDED');
        expect(pub.body.data.branding).toBeUndefined();
    });

    const mockAcmeBranding = () => {
        vi.mocked(WhiteLabelSettings.findOne).mockReturnValue({
            lean: vi.fn().mockResolvedValue({
                enabled: true,
                displayName: 'Acme Portal',
                logoUrl: 'https://cdn.example.com/logo.png',
                faviconUrl: 'javascript:alert(1)',
                theme: { primaryColor: '#ff0000', secondaryColor: 'red;}' },
                loginPage: { heading: 'Hello Acme', subtitle: 'Acme staff only', bannerImageUrl: 'https://cdn.example.com/banner.jpg' },
            }),
        } as any);
        vi.mocked(Company.findById).mockReturnValueOnce({
            select: () => ({ lean: vi.fn().mockResolvedValue({ logoUrl: null }) }),
        } as any);
    };

    it('public tenant data exposes no internal ids', async () => {
        wlPlan.entitled = true;
        mockAcmeBranding();
        const res = await request(app).get('/api/v1/public/tenant').set('Host', 'acme.uworksphere.com');
        const body = JSON.stringify(res.body);
        expect(res.body.data.status).toBe('ACTIVE');
        expect(res.body.data.branding.displayName).toBe('Acme Portal');
        expect(res.body.data.branding.faviconUrl).toBeNull(); // unsafe URL dropped
        expect(res.body.data.branding.primaryColor).toBeNull(); // colours are not part of white-labeling
        expect(res.body.data.branding.secondaryColor).toBeNull();
        expect(res.body.data.branding.loginHeading).toBe('Hello Acme');
        expect(res.body.data.branding.loginSubtitle).toBe('Acme staff only');
        expect(res.body.data.branding.loginBannerUrl).toBe('https://cdn.example.com/banner.jpg');
        expect(body).not.toContain(A.companyId);
        expect(body).not.toContain(A.tenantId);
    });

    it('saved login branding is ignored when the plan does not include white-labeling', async () => {
        wlPlan.entitled = false;
        mockAcmeBranding();
        const res = await request(app).get('/api/v1/public/tenant').set('Host', 'acme.uworksphere.com');
        wlPlan.entitled = true;
        const b = res.body.data.branding;
        expect(b.whiteLabelEnabled).toBe(false);
        expect(b.loginSubtitle).toBeNull();
        expect(b.loginBannerUrl).toBeNull();
        expect(b.loginHeading).not.toBe('Hello Acme');
        expect(b.displayName).not.toBe('Acme Portal');
    });

    it('rejects a malformed ?subdomain=', async () => {
        const res = await request(app).get('/api/v1/public/tenant?subdomain=%3Cscript%3E').set('Host', 'uworksphere.com');
        expect(res.status).toBe(400);
    });
});

describe('session ↔ tenant binding', () => {
    const app = buildApp();

    it("Company A's token works on A's subdomain", async () => {
        const userId = new Types.ObjectId().toString();
        mockActiveUser(userId, A.companyId);
        const res = await request(app)
            .get('/api/v1/secure')
            .set('Host', 'acme.uworksphere.com')
            .set('Authorization', `Bearer ${tokenFor(A.companyId, 'EMPLOYEE', userId)}`);
        expect(res.status).toBe(200);
    });

    it("Company A's token is refused on Company B's subdomain", async () => {
        const userId = new Types.ObjectId().toString();
        mockActiveUser(userId, A.companyId);
        const res = await request(app)
            .get('/api/v1/secure')
            .set('Host', 'beta.uworksphere.com')
            .set('Authorization', `Bearer ${tokenFor(A.companyId, 'EMPLOYEE', userId)}`);
        expect(res.status).toBe(403);
    });

    it('Super Admin tokens are refused on company subdomains', async () => {
        const res = await request(app)
            .get('/api/v1/secure')
            .set('Host', 'acme.uworksphere.com')
            .set('Authorization', `Bearer ${tokenFor(undefined, 'SUPER_ADMIN')}`);
        expect(res.status).toBe(403);
    });

    it('suspended membership in a secondary company blocks access immediately', async () => {
        const userId = new Types.ObjectId().toString();
        mockActiveUser(userId, B.companyId); // primary company is B …
        vi.mocked(Company.findById).mockResolvedValue({ _id: A.companyId, status: 'ACTIVE', isActive: true } as any);
        vi.mocked(CompanyMember.findOne).mockResolvedValue({ status: 'SUSPENDED' } as any); // … suspended in A
        const res = await request(app)
            .get('/api/v1/secure')
            .set('Host', 'acme.uworksphere.com')
            .set('Authorization', `Bearer ${tokenFor(A.companyId, 'EMPLOYEE', userId)}`);
        expect(res.status).toBe(403);
    });

    it('removed from a secondary company (no membership row) → blocked', async () => {
        const userId = new Types.ObjectId().toString();
        mockActiveUser(userId, B.companyId);
        vi.mocked(Company.findById).mockResolvedValue({ _id: A.companyId, status: 'ACTIVE', isActive: true } as any);
        vi.mocked(CompanyMember.findOne).mockResolvedValue(null);
        const res = await request(app)
            .get('/api/v1/secure')
            .set('Host', 'acme.uworksphere.com')
            .set('Authorization', `Bearer ${tokenFor(A.companyId, 'EMPLOYEE', userId)}`);
        expect(res.status).toBe(403);
    });
});
