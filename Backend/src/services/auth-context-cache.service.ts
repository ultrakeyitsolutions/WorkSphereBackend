/**
 * Short-lived, in-process cache for the data `authenticate` re-checks on every
 * request (user status/role, company status, extra-company membership).
 *
 * Why: those checks used to cost 3–4 sequential MongoDB round trips per request.
 *
 * Safety:
 *  - Entries live at most AUTH_CONTEXT_CACHE_TTL_MS (default 30 s).
 *  - Writes to User / Company / CompanyMember / TenantMembership evict entries
 *    immediately through Mongoose hooks (see `authContextInvalidationPlugin`),
 *    and the eviction is broadcast over Redis so every PM2 worker drops it too.
 *    A suspension or role change therefore applies on the next request.
 *  - Disabled under tests so each test sees the database/mocks directly.
 *
 * This module must not import any model (it is imported by model files).
 */
import type { Schema } from 'mongoose';
import { getRedisClient, createSubscriberConnection } from '../config/redis';

const CHANNEL = 'worksphere:auth-context:invalidate';
const MAX_ENTRIES = 20_000;

const isTestEnv = () => process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);
const ttlMs = () => {
    const raw = Number(process.env.AUTH_CONTEXT_CACHE_TTL_MS);
    return Number.isFinite(raw) && raw >= 0 ? raw : 30_000;
};

type Entry<T> = { value: T; expiresAt: number };

class TtlMap<T> {
    private map = new Map<string, Entry<T>>();

    get(key: string): T | undefined {
        const hit = this.map.get(key);
        if (!hit) return undefined;
        if (hit.expiresAt <= Date.now()) {
            this.map.delete(key);
            return undefined;
        }
        return hit.value;
    }

    set(key: string, value: T): void {
        const ttl = ttlMs();
        if (ttl <= 0) return;
        if (this.map.size >= MAX_ENTRIES) {
            // Drop the oldest insertion (Map keeps insertion order).
            const oldest = this.map.keys().next().value;
            if (oldest !== undefined) this.map.delete(oldest);
        }
        this.map.set(key, { value, expiresAt: Date.now() + ttl });
    }

    delete(key: string): void {
        this.map.delete(key);
    }

    deleteByPrefix(prefix: string): void {
        for (const key of this.map.keys()) {
            if (key.startsWith(prefix)) this.map.delete(key);
        }
    }

    deleteBySuffix(suffix: string): void {
        for (const key of this.map.keys()) {
            if (key.endsWith(suffix)) this.map.delete(key);
        }
    }

    clear(): void {
        this.map.clear();
    }
}

export interface CachedAuthUser {
    _id: unknown;
    isActive?: boolean;
    isDeleted?: boolean;
    status?: string;
    accountStatus?: string;
    mustChangePassword?: boolean;
    mfaEnabled?: boolean;
    platformRole?: string | null;
    companyId?: unknown;
    role?: { name?: string } | null;
}

export interface CachedAuthCompany {
    _id: unknown;
    signupAccessEndsAt?: Date | string | null;
    status?: string;
    isActive?: boolean;
}

/** What the database says about one user in one company (see access-control/actor.service.ts). */
export interface CompanyMembershipFacts {
    /** CompanyMember.status, or null without a record. */
    memberStatus: string | null;
    memberType: string | null;
    /** Role on an ACTIVE TenantMembership, or null without one. Undefined: not read yet. */
    tenantRole?: string | null;
    /** Company.adminId is this user. Undefined: not read yet. */
    isOwner?: boolean;
    /**
     * PR 9: the membership's own permission overrides (catalogue keys). `version` null: not
     * migrated. Undefined: not read yet (facts cached before PR 9 code ran).
     */
    permissions?: { granted: string[]; revoked: string[]; version: number | null };
}

const users = new TtlMap<CachedAuthUser>();
const companies = new TtlMap<CachedAuthCompany>();
const memberships = new TtlMap<boolean>(); // key `${userId}:${companyId}`
const membershipFacts = new TtlMap<CompanyMembershipFacts>(); // key `${userId}:${companyId}`
/** Grows with every eviction, so a lookup that started before a change is not stored after it. */
let evictionEpoch = 0;

type InvalidationMessage = { kind: 'user' | 'company' | 'all'; id?: string; origin: string };
const ORIGIN = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
let subscriberStarted = false;

function evictLocal(msg: Pick<InvalidationMessage, 'kind' | 'id'>): void {
    evictionEpoch++;
    if (msg.kind === 'all' || !msg.id) {
        users.clear();
        companies.clear();
        memberships.clear();
        membershipFacts.clear();
        return;
    }
    if (msg.kind === 'user') {
        users.delete(msg.id);
        memberships.deleteByPrefix(`${msg.id}:`);
        membershipFacts.deleteByPrefix(`${msg.id}:`);
        return;
    }
    companies.delete(msg.id);
    membershipFacts.deleteBySuffix(`:${msg.id}`); // ownership (Company.adminId) may have changed
}

function broadcast(msg: Pick<InvalidationMessage, 'kind' | 'id'>): void {
    if (isTestEnv()) return;
    try {
        const redis = getRedisClient();
        if (!redis || redis.status === 'end' || redis.status === 'close') return;
        redis.publish(CHANNEL, JSON.stringify({ ...msg, origin: ORIGIN })).catch(() => {});
    } catch {
        // Redis is optional; the TTL still bounds staleness.
    }
}

export const AuthContextCache = {
    enabled(): boolean {
        return !isTestEnv() && ttlMs() > 0;
    },

    getUser: (userId: string) => (AuthContextCache.enabled() ? users.get(userId) : undefined),
    setUser: (userId: string, value: CachedAuthUser) => {
        if (AuthContextCache.enabled()) users.set(userId, value);
    },

    getCompany: (companyId: string) => (AuthContextCache.enabled() ? companies.get(companyId) : undefined),
    setCompany: (companyId: string, value: CachedAuthCompany) => {
        if (AuthContextCache.enabled()) companies.set(companyId, value);
    },

    getMembership: (userId: string, companyId: string) =>
        AuthContextCache.enabled() ? memberships.get(`${userId}:${companyId}`) : undefined,
    setMembership: (userId: string, companyId: string, active: boolean) => {
        if (AuthContextCache.enabled()) memberships.set(`${userId}:${companyId}`, active);
    },

    epoch: (): number => evictionEpoch,
    getMembershipFacts: (userId: string, companyId: string) =>
        AuthContextCache.enabled() ? membershipFacts.get(`${userId}:${companyId}`) : undefined,
    /** @param epoch value of `epoch()` from before the facts were read */
    setMembershipFacts: (userId: string, companyId: string, facts: CompanyMembershipFacts, epoch: number) => {
        if (AuthContextCache.enabled() && epoch === evictionEpoch) membershipFacts.set(`${userId}:${companyId}`, facts);
    },

    invalidateUser(userId: string): void {
        evictLocal({ kind: 'user', id: userId });
        broadcast({ kind: 'user', id: userId });
    },
    invalidateCompany(companyId: string): void {
        evictLocal({ kind: 'company', id: companyId });
        broadcast({ kind: 'company', id: companyId });
    },
    invalidateAll(): void {
        evictLocal({ kind: 'all' });
        broadcast({ kind: 'all' });
    },

    /** Listen for evictions published by other workers. Call once at startup. */
    initRedisSubscriber(): void {
        if (subscriberStarted || isTestEnv()) return;
        subscriberStarted = true;
        try {
            const redis = getRedisClient();
            if (!redis) return;
            const sub = createSubscriberConnection('AuthContextCache');
            sub.subscribe(CHANNEL).catch(() => {});
            sub.on('message', (channel: string, raw: string) => {
                if (channel !== CHANNEL) return;
                try {
                    const msg = JSON.parse(raw) as InvalidationMessage;
                    if (msg.origin === ORIGIN) return;
                    evictLocal(msg);
                } catch {
                    evictLocal({ kind: 'all' });
                }
            });
            // If the subscription drops we may miss evictions: clear everything on reconnect.
            sub.on('ready', () => evictLocal({ kind: 'all' }));
        } catch {
            // Redis optional.
        }
    },
};

// ─── Mongoose plugin: evict on every write to the source collections ─────────

type Kind = 'user' | 'company' | 'membership';

const QUERY_WRITE_OPS = [
    'updateOne',
    'updateMany',
    'findOneAndUpdate',
    'findOneAndDelete',
    'findOneAndReplace',
    'replaceOne',
    'deleteOne',
    'deleteMany',
] as const;

function idFrom(value: unknown): string | undefined {
    if (value == null) return undefined;
    if (typeof value === 'string') return value;
    if (typeof value === 'object' && typeof (value as any).toHexString === 'function') {
        return (value as any).toHexString();
    }
    return undefined; // operator objects like { $in: [...] } → caller clears all
}

function evictForDoc(kind: Kind, doc: any): void {
    if (!doc) return;
    if (kind === 'user') {
        const id = idFrom(doc._id);
        if (id) return AuthContextCache.invalidateUser(id);
    } else if (kind === 'company') {
        const id = idFrom(doc._id);
        if (id) return AuthContextCache.invalidateCompany(id);
    } else {
        const userId = idFrom(doc.userId);
        if (userId) return AuthContextCache.invalidateUser(userId);
    }
    AuthContextCache.invalidateAll();
}

function evictForFilter(kind: Kind, filter: Record<string, unknown> | undefined): void {
    const key = kind === 'membership' ? 'userId' : '_id';
    const id = idFrom(filter?.[key]);
    if (!id) return AuthContextCache.invalidateAll();
    if (kind === 'company') return AuthContextCache.invalidateCompany(id);
    AuthContextCache.invalidateUser(id);
}

/**
 * Apply to User, Company, CompanyMember and TenantMembership schemas
 * BEFORE `model()` is called.
 */
export function authContextInvalidationPlugin(kind: Kind) {
    return (schema: Schema) => {
        schema.post('save', function (doc: any) {
            evictForDoc(kind, doc);
        });
        schema.post(QUERY_WRITE_OPS as any, function (this: any) {
            try {
                evictForFilter(kind, typeof this.getFilter === 'function' ? this.getFilter() : undefined);
            } catch {
                AuthContextCache.invalidateAll();
            }
        });
        schema.post('deleteOne', { document: true, query: false }, function (doc: any) {
            evictForDoc(kind, doc);
        });
        schema.post('insertMany', function () {
            // New docs can't be cached yet, but a re-created membership might
            // replace a cached "inactive" answer.
            if (kind === 'membership') AuthContextCache.invalidateAll();
        });
        schema.post('bulkWrite' as any, function () {
            AuthContextCache.invalidateAll();
        });
    };
}
