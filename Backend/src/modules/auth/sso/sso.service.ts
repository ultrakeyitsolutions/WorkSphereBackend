import crypto from 'crypto';
import dns from 'dns/promises';
import { Request } from 'express';
import { z } from 'zod';
import { env } from '../../../config/env';
import { EntitlementService } from '../../../services/entitlement.service';
import { AppError } from '../../../utils/AppError';
import { encrypt } from '../../../utils/encryption';
import { parseOutboundUrl } from '../../../utils/outbound-request';
import { buildTenantBaseUrl, extractTenantSlugFromRequest, getPlatformHost, getPlatformRootUrl } from '../../../utils/tenant-url.util';
import { AuditLogService } from '../../audit-logs/audit-log.service';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { SSO } from '../../integrations/integration-features';
import { Company } from '../../super-admin/companies/company.model';
import { User } from '../../users/user.model';
import { ISsoConnection, SsoConnection, SsoDomain, SsoLogin } from './sso.models';
import { cleanCertificate, oidcEmail, oidcProvider, oidcStartUrl, samlEmail, samlStartUrl, SsoError } from './sso.protocols';

const LOGIN_TTL_MS = 10 * 60_000;
const CODE_TTL_MS = 2 * 60_000;
const MAX_DOMAINS = 10;
const secretValue = () => crypto.randomBytes(32).toString('base64url');
const hash = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const domainOf = (email: string) => email.slice(email.lastIndexOf('@') + 1).toLowerCase();

const DOMAIN = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])$/;
export const domainSchema = z.object({ domain: z.string({ error: 'Enter a domain' }).trim().toLowerCase().regex(DOMAIN, 'Enter a domain such as example.com') });
export const ssoSettingsSchema = z.object({
    protocol: z.enum(['OIDC', 'SAML'], { error: 'Choose OpenID Connect or SAML' }),
    enabled: z.boolean({ error: 'Choose whether it is on' }),
    required: z.boolean().default(false),
    oidc: z.object({
        issuer: z.string().trim().min(1, 'Enter the issuer').max(500, 'The issuer is too long'),
        clientId: z.string().trim().min(1, 'Enter the client ID').max(300, 'The client ID is too long'),
        /** Left out: keep the saved one. */
        clientSecret: z.string().trim().max(1000, 'The client secret is too long').optional(),
    }).optional(),
    saml: z.object({
        entryPoint: z.string().trim().min(1, 'Enter the sign-in address').max(1000, 'The sign-in address is too long'),
        idpEntityId: z.string().trim().min(1, 'Enter the entity ID').max(500, 'The entity ID is too long'),
        certificate: z.string().trim().min(1, 'Paste the certificate').max(10_000, 'The certificate is too long'),
    }).optional(),
});
export const ssoStartSchema = z.object({ email: z.string({ error: 'Enter your work email' }).trim().toLowerCase().pipe(z.email('Enter your work email')) });
export const ssoExchangeSchema = z.object({ code: z.string().min(20).max(200), verifier: z.string().min(20).max(200) });

export const ssoUrls = (companyId: string) => ({
    oidcCallback: `${env.API_PUBLIC_URL}/auth/sso/oidc/callback`,
    samlCallback: `${env.API_PUBLIC_URL}/auth/sso/saml/callback`,
    /** Different for each company, so an answer for one can't be used at another that has the same provider. */
    entityId: `${env.API_PUBLIC_URL}/auth/sso/saml/${companyId}`,
});

export class SsoService {
    /** Replaced in tests. */
    static resolveTxt = (name: string): Promise<string[][]> => dns.resolveTxt(name);

    // ── Settings of the company ──────────────────────────────────────────────

    static async settings(companyId: string) {
        const row = await SsoConnection.findOne({ companyId }).lean();
        return {
            included: await EntitlementService.hasFeature(companyId, SSO),
            protocol: row?.protocol ?? 'OIDC', enabled: row?.enabled ?? false, required: row?.required ?? false, lastLoginAt: row?.lastLoginAt ?? null,
            oidc: { issuer: row?.oidc?.issuer ?? '', clientId: row?.oidc?.clientId ?? '', hasSecret: Boolean(row?.oidc?.clientSecretEncrypted) },
            saml: { entryPoint: row?.saml?.entryPoint ?? '', idpEntityId: row?.saml?.idpEntityId ?? '', certificate: row?.saml?.certificate ?? '' },
            domains: (row?.domains ?? []).map((d) => ({ name: d.name, verifiedAt: d.verifiedAt, record: { type: 'TXT', name: `_worksphere-verify.${d.name}`, value: d.token } })),
            urls: ssoUrls(companyId),
        };
    }

    private static log(companyId: string, actorId: string, description: string, req?: any) {
        AuditLogService.log({ action: AuditAction.SSO_SETTINGS_CHANGED, actorId, companyId, success: true, description, req }).catch(() => {});
    }

    static async save(companyId: string, actorId: string, input: z.infer<typeof ssoSettingsSchema>, req?: any) {
        const row = (await SsoConnection.findOne({ companyId })) ?? new SsoConnection({ companyId });
        row.protocol = input.protocol;
        if (input.oidc) {
            const issuer = parseOutboundUrl(input.oidc.issuer, 'The issuer') && input.oidc.issuer;
            const saved = row.oidc?.clientSecretEncrypted;
            // The saved secret goes to the saved provider only, never to a new address.
            const same = row.oidc?.issuer === issuer && row.oidc?.clientId === input.oidc.clientId;
            const clientSecretEncrypted = input.oidc.clientSecret ? encrypt(input.oidc.clientSecret) : same ? saved : undefined;
            if (!clientSecretEncrypted && (input.protocol === 'OIDC' || saved)) throw AppError.badRequest('Enter the client secret');
            row.oidc = { issuer, clientId: input.oidc.clientId, clientSecretEncrypted };
        }
        if (input.saml) {
            let certificate: string;
            try {
                certificate = cleanCertificate(input.saml.certificate);
            } catch {
                throw AppError.badRequest('This is not a valid certificate. Paste the X.509 certificate of your login provider.');
            }
            // The browser goes there, not our server; still, only https keeps the sign-in private.
            row.saml = { entryPoint: parseOutboundUrl(input.saml.entryPoint, 'The sign-in address').toString(), idpEntityId: input.saml.idpEntityId, certificate };
        }
        if (input.enabled) {
            if (!row[input.protocol === 'OIDC' ? 'oidc' : 'saml']) throw AppError.badRequest('Fill in the login provider first');
            if (!row.domains.some((d) => d.verifiedAt)) throw AppError.badRequest('Prove at least one email domain first');
            if (input.protocol === 'OIDC') {
                await oidcProvider(row.oidc!.issuer, true).catch((err: any) => { throw AppError.badRequest(`The login provider could not be reached: ${err?.message}`); });
            }
        }
        row.enabled = input.enabled;
        row.required = input.enabled && input.required;
        await row.save();
        this.log(companyId, actorId, `Single sign-on ${row.enabled ? `on (${row.protocol}${row.required ? ', required' : ''})` : 'off'}`, req);
        return this.settings(companyId);
    }

    static async addDomain(companyId: string, actorId: string, name: string, req?: any) {
        const host = getPlatformHost();
        if (name === host || name.endsWith(`.${host}`)) throw AppError.badRequest('Enter a domain of your own company');
        const row = (await SsoConnection.findOne({ companyId })) ?? new SsoConnection({ companyId });
        if (row.domains.some((d) => d.name === name)) throw AppError.badRequest('This domain is already on the list');
        if (row.domains.length >= MAX_DOMAINS) throw AppError.badRequest(`You can add at most ${MAX_DOMAINS} domains`);
        row.domains.push({ name, token: `worksphere-verify=${crypto.randomBytes(20).toString('hex')}`, verifiedAt: null });
        await row.save();
        this.log(companyId, actorId, `Single sign-on domain added: ${name}`, req);
        return this.settings(companyId);
    }

    /** Only who controls the domain's DNS can add the record, so nobody can claim someone else's addresses. */
    static async verifyDomain(companyId: string, actorId: string, name: string, req?: any) {
        const row = await SsoConnection.findOne({ companyId });
        const domain = row?.domains.find((d) => d.name === name);
        if (!row || !domain) throw AppError.notFound('Domain not found');
        if (domain.verifiedAt) return this.settings(companyId);
        const records = await this.resolveTxt(`_worksphere-verify.${name}`).catch(() => [] as string[][]);
        if (!records.some((parts) => parts.join('').trim() === domain.token)) {
            throw AppError.badRequest('The TXT record was not found yet. New DNS records can take up to a few hours to appear.');
        }
        await SsoDomain.updateOne({ _id: name }, { $setOnInsert: { companyId } }, { upsert: true });
        const owner = await SsoDomain.findById(name).lean();
        if (String(owner?.companyId) !== companyId) throw AppError.conflict('Another company already uses this domain. Please contact support.');
        domain.verifiedAt = new Date();
        await row.save();
        this.log(companyId, actorId, `Single sign-on domain proven: ${name}`, req);
        return this.settings(companyId);
    }

    static async removeDomain(companyId: string, actorId: string, name: string, req?: any) {
        const row = await SsoConnection.findOne({ companyId });
        if (!row?.domains.some((d) => d.name === name)) throw AppError.notFound('Domain not found');
        row.domains = row.domains.filter((d) => d.name !== name) as any;
        if (!row.domains.some((d) => d.verifiedAt)) row.set({ enabled: false, required: false });
        await row.save();
        await SsoDomain.deleteOne({ _id: name, companyId });
        this.log(companyId, actorId, `Single sign-on domain removed: ${name}`, req);
        return this.settings(companyId);
    }

    // ── Signing in ───────────────────────────────────────────────────────────

    /** The working connection for an email address, if any. */
    private static async connectionFor(email: string): Promise<ISsoConnection | null> {
        const name = domainOf(email);
        const row = await SsoConnection.findOne({ enabled: true, domains: { $elemMatch: { name, verifiedAt: { $ne: null } } } }).lean();
        return row && (await EntitlementService.hasFeature(String(row.companyId), SSO)) ? row : null;
    }

    /** Must this member of the company use the company login? Never company admins: they are the way back in. */
    static async isRequired(companyId: string, email: string): Promise<boolean> {
        const name = domainOf(email);
        const wanted = await SsoConnection.exists({ companyId, enabled: true, required: true, domains: { $elemMatch: { name, verifiedAt: { $ne: null } } } });
        return Boolean(wanted) && EntitlementService.hasFeature(companyId, SSO);
    }

    /** Where the person started, so that they come back to the same address (sessionStorage is per address). */
    private static returnBase(req: Request, slug?: string | null): string {
        const tenant = extractTenantSlugFromRequest(req);
        if (tenant) {
            if (tenant !== slug) throw new AppError('Your email belongs to another workspace. Sign in on the main site.', 403, { code: 'CROSS_TENANT_ACCESS_DENIED' });
            return buildTenantBaseUrl(slug);
        }
        const root = new URL(getPlatformRootUrl());
        try {
            const origin = new URL(String(req.headers.origin ?? ''));
            if (origin.protocol === root.protocol && origin.port === root.port && origin.hostname === `www.${root.hostname}`) return origin.origin;
        } catch { /* no Origin header */ }
        return getPlatformRootUrl();
    }

    static async start(email: string, req: Request): Promise<{ url: string; verifier: string }> {
        const connection = await this.connectionFor(email);
        if (!connection) throw new AppError('No company login is set up for this email address. Sign in with your password.', 404, { code: 'SSO_NOT_CONFIGURED' });
        const companyId = String(connection.companyId);
        const company = await Company.findById(companyId).select('slug').lean();
        const returnBase = this.returnBase(req, company?.slug);
        const urls = ssoUrls(companyId);
        const [state, verifier, nonce, pkceVerifier] = [secretValue(), secretValue(), secretValue(), secretValue()];
        let url: string;
        let samlRequestId = '';
        try {
            if (connection.protocol === 'OIDC') url = await oidcStartUrl(connection.oidc!, { state, nonce, pkceVerifier, redirectUri: urls.oidcCallback, email });
            else ({ url, requestId: samlRequestId } = await samlStartUrl(connection.saml!, { entityId: urls.entityId, callbackUrl: urls.samlCallback }, state));
        } catch (err: any) {
            console.error(`[SSO] company ${companyId} could not start:`, err?.message);
            throw new AppError("Your company's login page can't be reached right now. Please try again, or tell your administrator.", 502, { code: 'SSO_UNAVAILABLE' });
        }
        await SsoLogin.create({
            companyId, protocol: connection.protocol, stateHash: hash(state), verifierHash: hash(verifier), returnBase, nonce, pkceVerifier, samlRequestId,
            expiresAt: new Date(Date.now() + LOGIN_TTL_MS),
        });
        return { url, verifier };
    }

    /** The answer of the login provider. Always ends in an address to send the browser to. */
    static async callback(protocol: 'OIDC' | 'SAML', input: { state: unknown; code?: unknown; error?: unknown; response?: unknown }, req: Request): Promise<string> {
        const page = (base: string, params: Record<string, string>) => `${base}/auth/sso?${new URLSearchParams(params)}`;
        const state = typeof input.state === 'string' ? input.state : '';
        // Claimed in one step: a second copy of the same answer finds nothing.
        const login = state
            ? await SsoLogin.findOneAndUpdate({ stateHash: hash(state), protocol, status: 'STARTED', expiresAt: { $gt: new Date() } }, { $set: { status: 'CHECKING' } }).lean()
            : null;
        if (!login) return page(getPlatformRootUrl(), { error: 'This sign-in has expired. Please start again.' });
        const companyId = String(login.companyId);
        let email: string | null = null;
        try {
            const connection = await SsoConnection.findOne({ companyId, enabled: true, protocol }).lean();
            if (!connection || !(await EntitlementService.hasFeature(companyId, SSO))) throw new SsoError('The company login has been turned off.');
            const urls = ssoUrls(companyId);
            if (protocol === 'OIDC') {
                if (typeof input.code !== 'string' || !input.code) throw new SsoError(input.error === 'access_denied' ? 'The sign-in was cancelled.' : 'Your login provider reported a problem. Please try again.');
                email = await oidcEmail(connection.oidc!, { code: input.code, nonce: login.nonce, pkceVerifier: login.pkceVerifier, redirectUri: urls.oidcCallback });
            } else {
                if (typeof input.response !== 'string') throw new Error('No SAMLResponse');
                email = await samlEmail(connection.saml!, { entityId: urls.entityId, callbackUrl: urls.samlCallback }, login.samlRequestId, input.response);
            }
            // A provider speaks only for the domains its company has proven.
            const name = domainOf(email);
            if (!connection.domains.some((d) => d.name === name && d.verifiedAt)) throw new SsoError("Your email address doesn't belong to a domain of this company.");
            const user = await User.findOne({ email }).select('_id').lean();
            if (!user) throw new SsoError('There is no account for your email address yet. Ask your administrator to invite you.');
            const code = secretValue();
            await SsoLogin.updateOne({ _id: login._id }, { $set: { status: 'READY', codeHash: hash(code), userId: user._id, expiresAt: new Date(Date.now() + CODE_TTL_MS) } });
            return page(login.returnBase, { code });
        } catch (err: any) {
            if (!(err instanceof SsoError)) console.error(`[SSO] company ${companyId} sign-in failed:`, err?.message);
            AuditLogService.log({
                action: AuditAction.USER_LOGIN_FAILED, actorEmail: email ?? undefined, companyId, success: false,
                description: `Company login failed: ${String(err?.message || 'unknown error').slice(0, 300)}`, req,
            }).catch(() => {});
            return page(login.returnBase, { error: err instanceof SsoError ? err.message : "The company login didn't work. Please try again, or tell your administrator." });
        }
    }

    /**
     * The code came through the address bar, the verifier stayed in the browser that started. Both are
     * needed, so nobody can be signed in with a link that someone else made.
     */
    static async redeem(code: string, verifier: string): Promise<{ userId: string; companyId: string }> {
        const login = await SsoLogin.findOneAndUpdate(
            { codeHash: hash(code), verifierHash: hash(verifier), status: 'READY', expiresAt: { $gt: new Date() } },
            { $set: { status: 'USED', codeHash: null } }
        ).lean();
        if (!login) throw new AppError('This sign-in has expired. Please start again.', 400, { code: 'SSO_EXPIRED' });
        SsoConnection.updateOne({ companyId: login.companyId }, { $set: { lastLoginAt: new Date() } }, { timestamps: false }).catch(() => {});
        return { userId: String(login.userId), companyId: String(login.companyId) };
    }
}
