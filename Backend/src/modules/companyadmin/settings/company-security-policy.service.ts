import mongoose, { Types } from 'mongoose';
import { CompanySettings, DEFAULT_SECURITY_POLICIES } from './company-settings.model';
import CompanyMember from '../invitations/company-member.model';
import { AppError } from '../../../utils/AppError';

export interface SecurityPolicy {
    minPasswordLength: number;
    enforceAdminMfa: boolean;
    sessionTimeoutMinutes: number;
}

/** Another worker's change applies here after at most this long; this worker's own at once. */
const TTL_MS = 30_000;
const cache = new Map<string, { value: SecurityPolicy; expiresAt: number }>();
const cacheOff = () => process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);

const ADMIN_ROLES = new Set(['COMPANY_ADMIN', 'ADMIN']);

/**
 * The company's saved security rules (CompanySettings.securityPolicies), for the places that enforce
 * them: password changes, session refresh and `authenticate`.
 */
export class CompanySecurityPolicyService {
    static async get(companyId?: string | null): Promise<SecurityPolicy> {
        if (!companyId || !Types.ObjectId.isValid(companyId) || mongoose.connection.readyState !== 1) {
            return { ...DEFAULT_SECURITY_POLICIES };
        }
        const hit = cache.get(companyId);
        if (hit && hit.expiresAt > Date.now()) return hit.value;
        try {
            const doc: any = await CompanySettings.findOne({ companyId }, 'securityPolicies').lean();
            const value: SecurityPolicy = { ...DEFAULT_SECURITY_POLICIES, ...(doc?.securityPolicies || {}) };
            if (!cacheOff()) cache.set(companyId, { value, expiresAt: Date.now() + TTL_MS });
            return value;
        } catch (err: any) {
            // A failed read must not sign everyone out.
            console.error('[SecurityPolicy] could not read the company rules:', err?.message);
            return hit?.value ?? { ...DEFAULT_SECURITY_POLICIES };
        }
    }

    static invalidate(companyId: string): void {
        cache.delete(companyId);
    }

    static isAdminRole(role?: string | null): boolean {
        return ADMIN_ROLES.has(String(role || '').toUpperCase());
    }

    static async requiresMfa(companyId?: string | null, role?: string | null): Promise<boolean> {
        if (!companyId || !this.isAdminRole(role)) return false;
        return (await this.get(companyId)).enforceAdminMfa;
    }

    /** One account has one password, so the strictest rule among the user's companies applies. */
    static async minPasswordLengthFor(user: { _id?: unknown; companyId?: unknown }): Promise<number> {
        if (mongoose.connection.readyState !== 1) return DEFAULT_SECURITY_POLICIES.minPasswordLength;
        const memberships: any[] = await CompanyMember.find({ userId: user._id as any, status: 'ACTIVE' }, 'companyId').lean();
        const companyIds = new Set([user.companyId, ...memberships.map((m) => m.companyId)].filter(Boolean).map(String));
        const policies = await Promise.all([...companyIds].map((id) => this.get(id)));
        return Math.max(DEFAULT_SECURITY_POLICIES.minPasswordLength, ...policies.map((p) => p.minPasswordLength));
    }

    static assertLength(password: string, minLength: number): void {
        if (String(password || '').length < minLength) {
            throw AppError.badRequest(`Your company requires passwords of at least ${minLength} characters.`);
        }
    }

    static async assertPasswordLength(password: string, user: { _id?: unknown; companyId?: unknown }): Promise<void> {
        this.assertLength(password, await this.minPasswordLengthFor(user));
    }
}
