/**
 * Request-scoped authorization context (PR 8J).
 *
 * One context per HTTP request (AsyncLocalStorage), created by `accessContextMiddleware`. While the
 * rule `access-engine` is in shadow or enforce, the lookups an authorization needs (membership
 * facts, the account with its permissions, Module Access, a manager's scope, decisions) are read
 * once per request and reused by every check of that request: the mount-level and router-level
 * guards, the controller's resource check and the capabilities of the response.
 *
 * Isolation. An entry is keyed by what it depends on (company, person, resource, action) and
 * stamped with the policy revision when it was read. The revision changes whenever an existing
 * invalidation runs (AuthContextCache eviction on writes to User / Company / memberships, Module
 * Access invalidation, manager scope invalidation, feature settings). A stamped entry from an
 * older revision is never reused, so a request that changes permissions and then checks them
 * sees the change.
 *
 * Lifetime. The context ends with the request. Nothing is kept between requests: no new
 * long-lived cache is introduced. Outside a request (jobs, sockets, scripts, direct service
 * calls) there is no context and every lookup runs as before.
 *
 *   off      no reuse at all (the previous execution flow)
 *   shadow   reuse on; decisions unchanged
 *   enforce  reuse on
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { NextFunction, Request, Response } from 'express';
import { AuthContextCache } from '../../services/auth-context-cache.service';
import { getRuleMode } from './access-rules';

export const ACCESS_ENGINE_RULE = 'access-engine' as const;

let localRevision = 0;

/** Called by the existing invalidations (scope, module access, feature settings, permission saves). */
export function bumpPolicyRevision(): void {
    localRevision++;
}

/** Changes whenever any cached authorization input is invalidated. */
export const policyRevision = (): string => `${AuthContextCache.epoch()}:${localRevision}`;

interface Entry {
    revision: string;
    value: Promise<unknown>;
}

export interface AccessContextStats {
    hits: number;
    misses: number;
}

export class AccessRequestContext {
    private readonly entries = new Map<string, Entry>();
    readonly stats: AccessContextStats = { hits: 0, misses: 0 };

    /**
     * @param forceReuse reuse lookups in this context whatever the mode of rule access-engine.
     *        Used only by the access snapshot (PR 11), which asks many questions about one person
     *        in one request; existing endpoints never create such a context, so their flow in
     *        `off` is unchanged. Entries are still keyed and revision-stamped as above.
     */
    constructor(readonly forceReuse = false) {}

    /**
     * The value for `key` in this request, computed once per policy revision. A failed lookup
     * is not kept: the next caller tries again, as without the context.
     */
    memo<T>(key: string, compute: () => Promise<T>): Promise<T> {
        const revision = policyRevision();
        const hit = this.entries.get(key);
        if (hit && hit.revision === revision) {
            this.stats.hits++;
            return hit.value as Promise<T>;
        }
        this.stats.misses++;
        const value = compute();
        this.entries.set(key, { revision, value });
        value.catch(() => {
            if (this.entries.get(key)?.value === value) this.entries.delete(key);
        });
        return value;
    }

    /** Drops everything (used after this request itself changes access). */
    clear(): void {
        this.entries.clear();
    }

    get size(): number {
        return this.entries.size;
    }
}

const storage = new AsyncLocalStorage<AccessRequestContext>();

/** The context of the running request, if any. */
export const currentAccessContext = (): AccessRequestContext | undefined => storage.getStore();

/** Runs `fn` with its own context (tests, sockets that want reuse within one event). */
export function runWithAccessContext<T>(fn: () => T, context = new AccessRequestContext()): T {
    return storage.run(context, fn);
}

/** Whether request-scoped reuse is on (rule access-engine in shadow or enforce). */
export const contextReuseEnabled = (): boolean => getRuleMode(ACCESS_ENGINE_RULE) !== 'off';

/**
 * Reuses a lookup within the running request when reuse is on; otherwise runs it as before.
 * Keys must contain everything the value depends on (company, user, resource, action).
 */
export function memoizeInRequest<T>(key: string, compute: () => Promise<T>): Promise<T> {
    const running = currentAccessContext();
    const context = running && (running.forceReuse || contextReuseEnabled()) ? running : undefined;
    return context ? context.memo(key, compute) : compute();
}

/** Express middleware: one context per request. Cheap when the rule is off (no lookups are stored). */
export function accessContextMiddleware(_req: Request, _res: Response, next: NextFunction): void {
    storage.run(new AccessRequestContext(), () => next());
}

/**
 * Runs a read-only view (PR 11) with lookups reused inside it whatever the mode of rule
 * access-engine: the access snapshot, GET /access/features and GET /company/settings/entitlements.
 * Decisions are unchanged (the same lookups, read once); nothing outlives the call.
 */
export function withRequestReuse<T>(fn: () => Promise<T>): Promise<T> {
    return runWithAccessContext(fn, new AccessRequestContext(true));
}
