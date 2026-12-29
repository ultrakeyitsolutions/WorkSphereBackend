import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { SAML, ValidateInResponseTo } from '@node-saml/node-saml';
import { decrypt } from '../../../utils/encryption';
import { outboundRequest, parseOutboundUrl } from '../../../utils/outbound-request';
import { ISsoConnection } from './sso.models';

/** A reason that may be shown to the person who signs in. */
export class SsoError extends Error {}

const EMAIL = /^[^\s@<>"',;:]+@[^\s@<>"',;:]+\.[^\s@<>"',;:]+$/;
const asEmail = (value: unknown): string | null => {
    const text = String((Array.isArray(value) ? value[0] : value) ?? '').trim().toLowerCase();
    return text.length <= 254 && EMAIL.test(text) ? text : null;
};

// ── OpenID Connect ───────────────────────────────────────────────────────────

const ID_TOKEN_ALGORITHMS: jwt.Algorithm[] = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384'];
const DOCUMENT_TTL_MS = 10 * 60_000;
const documents = new Map<string, { at: number; value: any }>();

async function readJson(url: string, fresh = false): Promise<any> {
    const known = documents.get(url);
    if (known && !fresh && Date.now() - known.at < DOCUMENT_TTL_MS) return known.value;
    const res = await outboundRequest(url, { headers: { Accept: 'application/json' } });
    if (res.status !== 200) throw new Error(`${new URL(url).host} answered ${res.status}`);
    const value = JSON.parse(res.body);
    if (documents.size >= 500) documents.clear();
    documents.set(url, { at: Date.now(), value });
    return value;
}

export interface OidcProvider { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string; token_endpoint_auth_methods_supported?: string[] }

/** The provider's own description of itself. Its name must be exactly the one the company entered. */
export async function oidcProvider(issuer: string, fresh = false): Promise<OidcProvider> {
    const doc = await readJson(`${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`, fresh);
    if (doc?.issuer !== issuer) throw new Error(`The login provider calls itself "${String(doc?.issuer ?? '').slice(0, 200)}". Enter exactly this address as the issuer.`);
    for (const key of ['authorization_endpoint', 'token_endpoint', 'jwks_uri'] as const) parseOutboundUrl(doc[key], `The provider's ${key}`);
    return doc;
}

export async function oidcStartUrl(oidc: NonNullable<ISsoConnection['oidc']>, p: { state: string; nonce: string; pkceVerifier: string; redirectUri: string; email?: string }) {
    const provider = await oidcProvider(oidc.issuer);
    const url = new URL(provider.authorization_endpoint);
    const params: Record<string, string> = {
        response_type: 'code', client_id: oidc.clientId, redirect_uri: p.redirectUri, scope: 'openid email profile', state: p.state, nonce: p.nonce,
        code_challenge: crypto.createHash('sha256').update(p.pkceVerifier).digest('base64url'), code_challenge_method: 'S256',
        ...(p.email ? { login_hint: p.email } : {}),
    };
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    return url.toString();
}

async function signingKey(provider: OidcProvider, kid: string | undefined, alg: string) {
    const pick = (set: any) => (set?.keys ?? []).filter((k: any) => (!kid || k.kid === kid) && k.use !== 'enc' && (alg.startsWith('ES') ? k.kty === 'EC' : k.kty === 'RSA'));
    let keys = pick(await readJson(provider.jwks_uri));
    // Not there: the provider may have changed its keys since we last looked.
    if (!keys.length) keys = pick(await readJson(provider.jwks_uri, true));
    if (keys.length !== 1) throw new Error('The signing key of the login provider was not found');
    return crypto.createPublicKey({ key: keys[0], format: 'jwk' });
}

/** Swaps the code for an ID token, checks it and returns the email address in it. */
export async function oidcEmail(oidc: NonNullable<ISsoConnection['oidc']>, p: { code: string; nonce: string; pkceVerifier: string; redirectUri: string }): Promise<string> {
    const provider = await oidcProvider(oidc.issuer);
    const secret = decrypt(oidc.clientSecretEncrypted!);
    const form = new URLSearchParams({ grant_type: 'authorization_code', code: p.code, redirect_uri: p.redirectUri, code_verifier: p.pkceVerifier });
    const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
    const methods = provider.token_endpoint_auth_methods_supported;
    if (methods && !methods.includes('client_secret_basic') && methods.includes('client_secret_post')) {
        form.set('client_id', oidc.clientId);
        form.set('client_secret', secret);
    } else {
        const part = (v: string) => encodeURIComponent(v).replace(/%20/g, '+');
        headers.Authorization = `Basic ${Buffer.from(`${part(oidc.clientId)}:${part(secret)}`).toString('base64')}`;
    }
    const res = await outboundRequest(provider.token_endpoint, { method: 'POST', headers, body: form.toString() });
    let answer: any = null;
    try { answer = JSON.parse(res.body); } catch { /* handled below */ }
    if (res.status !== 200 || typeof answer?.id_token !== 'string') throw new Error(`The login provider refused the code (${res.status}${answer?.error ? `, ${String(answer.error).slice(0, 100)}` : ''})`);

    const header = jwt.decode(answer.id_token, { complete: true })?.header;
    if (!header || !ID_TOKEN_ALGORITHMS.includes(header.alg as jwt.Algorithm)) throw new Error('The ID token is signed in a way that is not accepted');
    const claims = jwt.verify(answer.id_token, await signingKey(provider, header.kid, header.alg), {
        algorithms: [header.alg as jwt.Algorithm], issuer: oidc.issuer, audience: oidc.clientId, nonce: p.nonce, clockTolerance: 60,
    }) as jwt.JwtPayload;
    if (!claims.exp) throw new Error('The ID token has no end time');
    if (Array.isArray(claims.aud) && claims.aud.length > 1 && claims.azp !== oidc.clientId) throw new Error('The ID token is for another application');
    if (claims.email_verified === false || claims.email_verified === 'false') throw new SsoError('Your login provider has not confirmed your email address.');
    // Microsoft leaves `email` out for accounts without a mailbox.
    const email = asEmail(claims.email) ?? (claims.email === undefined ? asEmail(claims.preferred_username) : null);
    if (!email) throw new SsoError('Your login provider did not send an email address.');
    return email;
}

// ── SAML ─────────────────────────────────────────────────────────────────────

const EMAIL_ATTRIBUTES = [
    'email', 'mail', 'emailAddress', 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress', 'urn:oid:0.9.2342.19200300.100.1.3',
];

/** The certificate with its header, whichever way it was pasted; throws when it is not one. */
export function cleanCertificate(input: string): string {
    const body = input.replace(/-----(BEGIN|END) CERTIFICATE-----/g, '').replace(/\s+/g, '');
    const pem = `-----BEGIN CERTIFICATE-----\n${body.match(/.{1,64}/g)?.join('\n') ?? ''}\n-----END CERTIFICATE-----\n`;
    void new crypto.X509Certificate(pem);
    return pem;
}

/**
 * `requestId` is the request this answer must belong to; null while making a new one. The caller has
 * already claimed the sign-in, so an answer is used once.
 */
function samlFor(saml: NonNullable<ISsoConnection['saml']>, urls: { entityId: string; callbackUrl: string }, requestId: string | null) {
    let created = '';
    const client = new SAML({
        entryPoint: saml.entryPoint, issuer: urls.entityId, callbackUrl: urls.callbackUrl, audience: urls.entityId,
        idpCert: saml.certificate, idpIssuer: saml.idpEntityId,
        wantAssertionsSigned: true, wantAuthnResponseSigned: false,
        signatureAlgorithm: 'sha256', digestAlgorithm: 'sha256',
        identifierFormat: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress', disableRequestedAuthnContext: true,
        acceptedClockSkewMs: 60_000,
        validateInResponseTo: ValidateInResponseTo.always,
        cacheProvider: {
            saveAsync: async (key: string, value: string) => { created = key; return { value, createdAt: Date.now() }; },
            getAsync: async (key: string) => (requestId && key === requestId ? new Date().toISOString() : null),
            removeAsync: async (key: string | null) => key,
        },
    });
    return { client, createdId: () => created };
}

export async function samlStartUrl(saml: NonNullable<ISsoConnection['saml']>, urls: { entityId: string; callbackUrl: string }, state: string) {
    const { client, createdId } = samlFor(saml, urls, null);
    const url = await client.getAuthorizeUrlAsync(state, {});
    if (!createdId()) throw new Error('The SAML request has no ID');
    return { url, requestId: createdId() };
}

export async function samlEmail(saml: NonNullable<ISsoConnection['saml']>, urls: { entityId: string; callbackUrl: string }, requestId: string, response: string): Promise<string> {
    const { client } = samlFor(saml, urls, requestId);
    const { profile, loggedOut } = await client.validatePostResponseAsync({ SAMLResponse: response });
    if (!profile || loggedOut) throw new Error('The answer contains no sign-in');
    if (profile.issuer !== saml.idpEntityId) throw new Error('The answer comes from another login provider');
    for (const name of EMAIL_ATTRIBUTES) {
        const email = asEmail((profile as any)[name]);
        if (email) return email;
    }
    const email = asEmail(profile.nameID);
    if (!email) throw new SsoError('Your login provider did not send an email address.');
    return email;
}
