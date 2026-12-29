/**
 * Organization permission resolution (ORG 5C). Pure functions: no query, no clock, no mode.
 * Authorization (org-permission-engine.ts) and the impact preview (org-permission-policy.service.ts)
 * both call these, so a preview always matches what enforcement will decide.
 *
 * ── Layers of one path (outermost first) ────────────────────────────────────────────
 *   1. COMPANY policy
 *   2. DEPARTMENT policies along the department chain, root first (sub-departments after parents)
 *   3. TEAM policy (team paths)
 *   4. POSITION policies for the person's position on this path, in context order:
 *        company context → each department of the chain → the team
 *      A position policy set in a department applies to holders of that position in that
 *      department and below; one set in a team applies in that team.
 *
 * ── One path, one permission ────────────────────────────────────────────────────────
 *   INHERIT (or no rule)  the layer adds nothing
 *   DENY                  the path is denied; no later (lower) layer can change it
 *   ALLOW                 the path is allowed; its scope is the narrowest ALLOW scope met so far
 *                         (a lower layer may narrow the scope, never widen it)
 *
 * ── Several paths (several departments / teams) ─────────────────────────────────────
 *   Each path is decided on its own. A path's DENY is relevant:
 *     - everywhere when it comes from the COMPANY layer,
 *     - to resources of that department and below when it comes from a department layer
 *       (or a position policy set in a department),
 *     - to resources of that team when it comes from the team layer (or a team position policy);
 *       a position policy of company context is relevant to the path's own team or department.
 *   For a resource: any relevant DENY wins; otherwise ALLOW when one path's grant covers the
 *   resource (scope below); otherwise, when grants exist but none reaches the resource, NOT_HELD
 *   (the scope limits it); otherwise NONE (existing behaviour).
 *   For a general check (no record): ALLOW when any path allows; else DENY when a company or
 *   department DENY is relevant; else NONE. For record permissions, team-only denials never affect
 *   general checks (they are applied on that team's records). For permissions without a record
 *   (options.general: PROJECT_CREATE, QUICK_MEETING_CREATE) a team DENY refuses its members, unless
 *   a separate ALLOW exists for them: another team's own rule, another department, or a position.
 *
 * ── Scope coverage (ALLOW, for one resource) ────────────────────────────────────────
 *   OWN                        the person created / owns the record
 *   ASSIGNED                   OWN, or the person is directly assigned (member, in charge, assignee)
 *   TEAM                       ASSIGNED, or the record is linked to the path's team
 *   DEPARTMENT                 TEAM, or the record is linked to a team of the path's department
 *   DEPARTMENT_AND_DESCENDANTS DEPARTMENT, or to a team of a department below it
 *   COMPANY                    any record of the company
 *   A confidential record is covered only through OWN or ASSIGNED, whatever the scope.
 *
 * ── ORG 8D: delegated paths ──────────────────────────────────────────────────────────
 *   A delegated path is the source holder's own path for the delegated unit, marked with the
 *   delegation. It answers only for the delegation's selected permissions (any other: NONE);
 *   the same policy layers apply to it (organization ceilings, DENYs); for record and unit
 *   permissions its scope is capped at the delegation scope (TEAM / DEPARTMENT /
 *   DEPARTMENT_AND_DESCENDANTS: never company-wide). A DENY met on a delegated path means only
 *   that the delegated grant does not exist: it is reported as NONE, so the delegate's
 *   independent paths are never restricted by someone else's position.
 *
 * ── ORG 7E: several departments, teams and positions ─────────────────────────────────
 *   Paths come only from ACTIVE memberships (SUSPENDED / ENDED give none) and stay independent:
 *   Engineering leadership is a path in Engineering and reaches Marketing resources only through
 *   a scope that covers them; a Marketing DENY is relevant to Marketing resources only; the
 *   primary membership never overrides a secondary path (each is decided on its own).
 *   Secondary department paths: for record-level permissions, grants from the department's own
 *   layers are capped at DEPARTMENT_AND_DESCENDANTS (no company-wide record access through a
 *   secondary membership unless a COMPANY-level policy grants it).
 *   Team paths whose department membership is SUSPENDED / ENDED: department ALLOW layers are
 *   skipped and DEPARTMENT scopes shrink to the team (team-level grants and every DENY remain).
 *   Resources linked to several teams / departments: any relevant DENY wins; otherwise any path
 *   whose grant covers one of the resource's units allows it (deterministic, order-free).
 *   Resources without a department: department DENYs stay relevant; scopes reach them only via
 *   OWN / ASSIGNED / TEAM (linked team) or COMPANY, as before.
 */
/*
 * ── Simple switches: "closest setting wins" (PolicySet.closest, per company) ─────────
 *   One path: company → company position → each department (then its position) → team (then its
 *   position); the last explicit rule wins, ALLOW or DENY.
 *   Several paths: a result set at a wider level is dropped when another path of the person has a
 *   closer one below it. If the remaining results disagree (two teams, two unrelated
 *   departments), DENY wins.
 *   The person's own setting is applied last and wins (finalHold).
 */
import {
    DecisionSource,
    OrgDecision,
    OrgPath,
    OrgPosition,
    PathDecision,
    PolicySet,
    PolicyRule,
    ResolvedPolicy,
    ResourceOrgContext,
    ResourceScope,
    ResolveOptions,
    narrower,
    scopeRank,
} from './org-permission.types';

export type Layer = { policy: ResolvedPolicy; kind: 'COMPANY' | 'DEPARTMENT' | 'TEAM' | 'POSITION'; relevance: Relevance };
export type Relevance = { kind: 'ALL' } | { kind: 'DEPARTMENT'; id: string } | { kind: 'TEAM'; id: string };

/** The policies that apply to one path, outermost first. `null`: the company policy only. */
export function layersFor(set: PolicySet, path: OrgPath | null): Layer[] {
    const out: Layer[] = [];
    const push = (key: string, kind: Layer['kind'], relevance: Relevance) => {
        const policy = set.byKey.get(key);
        if (policy) out.push({ policy, kind, relevance });
    };
    push('COMPANY', 'COMPANY', { kind: 'ALL' });
    if (!path) return out;
    for (const departmentId of path.departmentChain) push(`DEPARTMENT:${departmentId}`, 'DEPARTMENT', { kind: 'DEPARTMENT', id: departmentId });
    if (path.teamId) push(`TEAM:${path.teamId}`, 'TEAM', { kind: 'TEAM', id: path.teamId });
    const own: Relevance = path.teamId
        ? { kind: 'TEAM', id: path.teamId }
        : path.departmentChain.length
            ? { kind: 'DEPARTMENT', id: path.departmentChain[path.departmentChain.length - 1] }
            : { kind: 'ALL' };
    push(`POSITION:COMPANY:-:${path.position}`, 'POSITION', own);
    for (const departmentId of path.departmentChain) {
        push(`POSITION:DEPARTMENT:${departmentId}:${path.position}`, 'POSITION', { kind: 'DEPARTMENT', id: departmentId });
    }
    if (path.teamId) push(`POSITION:TEAM:${path.teamId}:${path.position}`, 'POSITION', { kind: 'TEAM', id: path.teamId });
    return out;
}

const sourceOf = (layer: Layer, rule: PolicyRule, scope: ResourceScope | null): DecisionSource => ({
    layer: layer.kind,
    targetKey: layer.policy.key,
    state: rule.state,
    scope,
    revision: layer.policy.revision,
});

export interface PathResult extends PathDecision {
    relevance: Relevance | null;
}

/**
 * One path, one permission. `widest` is the widest scope the permission supports (an ALLOW
 * without a scope means "as wide as allowed").
 */
export function resolvePath(set: PolicySet, path: OrgPath | null, permission: string, widest: ResourceScope, options: ResolveOptions = {}): PathResult {
    const trail: DecisionSource[] = [];
    let state: PathDecision['state'] = 'NONE';
    let scope: ResourceScope | null = null;
    let origin: DecisionSource | null = null;
    let originKind: PathDecision['originKind'] = null;
    let relevance: Relevance | null = null;
    // ORG 8D: a delegated path answers only for its selected permissions.
    if (path?.delegation && !path.delegation.permissions.includes(permission)) {
        return { state: 'NONE', scope: null, origin: null, originKind: null, trail, path, relevance: null };
    }
    for (const layer of layersFor(set, path)) {
        const rule = layer.policy.rules.get(permission);
        if (!rule || rule.state === 'INHERIT') continue;
        if (rule.state === 'DENY') {
            const source = sourceOf(layer, rule, null);
            trail.push(source);
            // ORG 8D: the delegated grant does not exist; the delegate's own paths decide alone.
            if (path?.delegation) return { state: 'NONE', scope: null, origin: source, originKind: null, trail, path, relevance: null };
            return { state: 'DENY', scope: null, origin: source, originKind: layer.kind, trail, path, relevance: layer.relevance };
        }
        // ORG 7E: through a suspended / ended department membership, department-derived grants are ignored.
        if (path?.departmentAccess === false && layer.relevance.kind === 'DEPARTMENT') continue;
        let requested = rule.scope && scopeRank(rule.scope) <= scopeRank(widest) ? rule.scope : widest;
        // ORG 7E: a secondary membership's own layers never give company-wide record access.
        if (options.resourceScoped && path?.membership === 'SECONDARY' && !isCompanyLevel(layer) && scopeRank(requested) > scopeRank('DEPARTMENT_AND_DESCENDANTS')) {
            requested = 'DEPARTMENT_AND_DESCENDANTS';
        }
        // ORG 8D: delegated record / unit grants never reach beyond the delegation scope.
        if (path?.delegation && (options.resourceScoped || options.unitScoped) && scopeRank(requested) > scopeRank(path.delegation.scope)) {
            requested = path.delegation.scope;
        }
        scope = scope ? narrower(scope, requested) : requested;
        state = 'ALLOW';
        origin = sourceOf(layer, rule, scope);
        originKind = layer.kind;
        relevance = layer.relevance;
        trail.push(sourceOf(layer, rule, requested));
    }
    return { state, scope, origin, originKind, trail, path, relevance };
}

/** ORG 7E: the company policy and company-context position policies (not tied to one department). */
const isCompanyLevel = (layer: Layer): boolean => layer.kind === 'COMPANY' || layer.policy.key.startsWith('POSITION:COMPANY:');

/** The policy keys of one path from the widest to the closest level (closest setting wins). */
export function closestKeys(path: OrgPath | null): string[] {
    if (!path) return ['COMPANY'];
    const keys = ['COMPANY', `POSITION:COMPANY:-:${path.position}`];
    for (const id of path.departmentChain) keys.push(`DEPARTMENT:${id}`, `POSITION:DEPARTMENT:${id}:${path.position}`);
    if (path.teamId) keys.push(`TEAM:${path.teamId}`, `POSITION:TEAM:${path.teamId}:${path.position}`);
    return keys;
}

/** Whether "closest setting wins" decides this permission for this company. */
export const usesClosest = (set: PolicySet, options: ResolveOptions): boolean => Boolean(set.closest) && !options.unitScoped;

function layerOf(policy: ResolvedPolicy): Layer {
    const [kind, second, third] = policy.key.split(':');
    if (kind === 'DEPARTMENT') return { policy, kind: 'DEPARTMENT', relevance: { kind: 'DEPARTMENT', id: second } };
    if (kind === 'TEAM') return { policy, kind: 'TEAM', relevance: { kind: 'TEAM', id: second } };
    if (kind === 'POSITION' && second !== 'COMPANY') return { policy, kind: 'POSITION', relevance: { kind: second as 'DEPARTMENT' | 'TEAM', id: third } };
    return { policy, kind: kind === 'POSITION' ? 'POSITION' : 'COMPANY', relevance: { kind: 'ALL' } };
}

/** One path, closest setting wins: the last explicit rule on the way down. */
function resolvePathClosest(set: PolicySet, path: OrgPath | null, permission: string, widest: ResourceScope, options: ResolveOptions): PathResult & { open?: boolean } {
    const out: PathResult & { open?: boolean } = { state: 'NONE', scope: null, origin: null, originKind: null, trail: [], path, relevance: null };
    for (const key of closestKeys(path)) {
        const policy = set.byKey.get(key);
        const rule = policy?.rules.get(permission);
        if (!policy || !rule || rule.state === 'INHERIT') continue;
        const layer = layerOf(policy);
        // ORG 7E: through a suspended / ended department membership, department-derived grants are ignored.
        if (rule.state === 'ALLOW' && path?.departmentAccess === false && layer.relevance.kind === 'DEPARTMENT') continue;
        // On without a scope: allowed on the records the person takes part in (never the whole company).
        const open = rule.state === 'ALLOW' && Boolean(options.resourceScoped) && !rule.scope;
        const scope = rule.state === 'DENY' ? null : open ? 'TEAM' : rule.scope && scopeRank(rule.scope) <= scopeRank(widest) ? rule.scope : widest;
        const source = sourceOf(layer, rule, scope);
        out.trail.push(source);
        out.state = rule.state;
        out.scope = scope;
        out.origin = source;
        out.originKind = layer.kind;
        out.relevance = layer.relevance;
        out.open = open;
    }
    return out;
}

function resolveOrgClosest(set: PolicySet, paths: OrgPath[], permission: string, widest: ResourceScope, options: ResolveOptions): OrgDecision {
    const ownPaths = paths.filter((p) => !p.delegation);
    const own = (ownPaths.length ? ownPaths : [null]).map((path) => resolvePathClosest(set, path, permission, widest, options));
    // Delegated access is separate, temporary access: it can add a grant, never a refusal.
    const delegated = paths.filter((p) => p.delegation).map((path) => resolvePath(set, path, permission, widest, options));
    const superseded = (r: PathResult): boolean => own.some((other) => {
        if (other === r || !other.origin || !r.origin) return false;
        const keys = closestKeys(other.path);
        const at = keys.indexOf(r.origin.targetKey!);
        return at >= 0 && at < keys.indexOf(other.origin.targetKey!);
    });
    const standing = own.filter((r) => r.state !== 'NONE' && !superseded(r));
    const denies = standing.filter((r) => r.state === 'DENY');
    const deciding = denies.length ? denies : standing;
    const grants = [
        ...(denies.length ? [] : standing.map((r) => ({ scope: r.scope!, path: r.path, open: r.open }))),
        ...delegated.filter((r) => r.state === 'ALLOW').map((r) => ({ scope: r.scope!, path: r.path })),
    ];
    // The deciding results first; the ones a closer (or an Off) setting overrode no longer have a say.
    const trail = [...deciding, ...own.filter((r) => !deciding.includes(r)).map((r) => ({ ...r, state: 'NONE' as const })), ...delegated];
    return {
        state: grants.length ? 'ALLOW' : denies.length ? 'DENY' : 'NONE',
        grants,
        denies: grants.length ? [] : denies.map((r) => ({ path: r.path, teamOnly: false, relevance: { kind: 'ALL' as const } })),
        trail,
        closest: true,
    };
}

/** Every path of a person (the company layer alone when they have none). */
export function resolveOrg(set: PolicySet, paths: OrgPath[], permission: string, widest: ResourceScope, options: ResolveOptions = {}): OrgDecision {
    if (usesClosest(set, options)) return resolveOrgClosest(set, paths, permission, widest, options);
    const results = (paths.length ? paths : [null]).map((path) => resolvePath(set, path, permission, widest, options));
    const teamDenies = options.general ? results.filter((r) => r.state === 'DENY' && r.relevance?.kind === 'TEAM') : [];
    // A team DENY narrows the company's and its own departments' ALLOW, also when the same person
    // reaches that ALLOW through their department membership or another team.
    const narrowed = (r: PathResult): boolean => !r.path?.delegation && teamDenies.some((d) =>
        r.originKind === 'COMPANY'
        || (r.originKind === 'DEPARTMENT' && r.relevance?.kind === 'DEPARTMENT' && !!d.path?.departmentChain.includes(r.relevance.id)));
    const grants = results.filter((r) => r.state === 'ALLOW' && !narrowed(r)).map((r) => ({ scope: r.scope!, path: r.path }));
    const denies = results.filter((r) => r.state === 'DENY').map((r) => ({ path: r.path, teamOnly: !options.general && r.relevance?.kind === 'TEAM', relevance: r.relevance }));
    const state: OrgDecision['state'] = grants.length ? 'ALLOW' : denies.length ? 'DENY' : 'NONE';
    return { state, grants, denies, trail: results };
}

/** Whether a DENY with this relevance applies to a resource. */
export function denyRelevant(relevance: Relevance | null | undefined, ctx: ResourceOrgContext): boolean {
    if (!relevance || relevance.kind === 'ALL') return true;
    if (relevance.kind === 'TEAM') return ctx.teamIds.has(relevance.id);
    // Department: the resource is in that department or below, or has no organizational context.
    if (ctx.teamIds.size === 0) return true;
    for (const chain of ctx.departmentAncestry.values()) if (chain.includes(relevance.id)) return true;
    return false;
}

/** Whether one ALLOW grant covers a resource. */
export function covers(grant: { scope: ResourceScope; path: OrgPath | null }, ctx: ResourceOrgContext): boolean {
    const { scope, path } = grant;
    const direct = ctx.own || ctx.assigned;
    if (scope === 'OWN') return ctx.own;
    if (scope === 'ASSIGNED') return direct;
    if (direct) return true;
    // Confidential records: only through OWN / ASSIGNED (existing confidentiality stays mandatory).
    if (ctx.confidential) return false;
    if (scope === 'COMPANY') return true;
    if (!path) return false;
    if (scope === 'TEAM') return !!path.teamId && ctx.teamIds.has(path.teamId);
    // ORG 7E: department scopes of a team path whose department membership is suspended / ended reach the team only.
    if (path.departmentAccess === false) return !!path.teamId && ctx.teamIds.has(path.teamId);
    const leaf = path.departmentChain[path.departmentChain.length - 1];
    if (scope === 'DEPARTMENT') {
        if (path.teamId && ctx.teamIds.has(path.teamId)) return true;
        return !!leaf && ctx.departmentIds.has(leaf);
    }
    // DEPARTMENT_AND_DESCENDANTS
    if (path.teamId && ctx.teamIds.has(path.teamId)) return true;
    if (!leaf) return false;
    for (const chain of ctx.departmentAncestry.values()) if (chain.includes(leaf)) return true;
    return false;
}

export type ResourceHold = 'HELD' | 'NOT_HELD' | 'NONE';

/**
 * The organization's answer for one permission on one resource (before individual overrides):
 * HELD (a grant covers it), NOT_HELD (a relevant DENY, or rules exist but none covers it), NONE.
 */
export function holdForResource(decision: OrgDecision, ctx: ResourceOrgContext): ResourceHold {
    if (decision.closest) {
        if (decision.denies.length) return 'NOT_HELD';
        if (decision.grants.some((grant) => grant.open || covers(grant, ctx))) return 'HELD';
        return decision.grants.length ? 'NOT_HELD' : 'NONE';
    }
    for (const result of decision.trail) {
        if (result.state === 'DENY' && denyRelevant((result as PathResult).relevance, ctx)) return 'NOT_HELD';
    }
    if (decision.grants.some((grant) => covers(grant, ctx))) return 'HELD';
    // Grants exist but none reaches this record: the scope limits it. Only irrelevant
    // (other teams') denials and no grant: the organization has nothing to say here.
    return decision.grants.length ? 'NOT_HELD' : 'NONE';
}

/** The organization's answer for a general check (no record): HELD, NOT_HELD or NONE. */
export function holdGeneral(decision: OrgDecision): ResourceHold {
    if (decision.grants.length) return 'HELD';
    return decision.denies.some((d) => !d.teamOnly) ? 'NOT_HELD' : 'NONE';
}

/**
 * Final discretionary answer for one permission (mandatory layers are checked elsewhere):
 *   individual revocation      → not held
 *   individual grant           → held, where "closest setting wins" (`individual`)
 *   organization HELD / NOT_HELD → as the organization says
 *   organization NONE          → the existing answer (role, default-on, individual grant)
 * Clients never receive organization grants (they stay read-only unless granted individually).
 */
export function finalHold(input: { org: ResourceHold; legacy: boolean; revoked: boolean; isClient: boolean; individual?: boolean }): boolean {
    if (input.revoked) return false;
    if (input.individual) return true;
    if (input.org === 'NOT_HELD') return false;
    if (input.org === 'HELD') return input.isClient ? input.legacy : true;
    return input.legacy;
}

// ── Organizational paths (pure; shared by enforcement and the impact preview) ──────────

export interface DepartmentNodeLite {
    id: string;
    parentId: string | null;
    status: string;
}

/** Root-first chain of a department, or null when it or an ancestor is not ACTIVE (or missing / cyclic). */
export function departmentChain(departmentId: string, tree: Map<string, DepartmentNodeLite>, requireActive = true): string[] | null {
    const chain: string[] = [];
    const seen = new Set<string>();
    let current: string | null = departmentId;
    while (current) {
        if (seen.has(current)) return null;
        seen.add(current);
        const node = tree.get(current);
        if (!node) return null;
        if (requireActive && node.status !== 'ACTIVE') return null;
        chain.unshift(current);
        current = node.parentId;
    }
    return chain;
}

export interface PathFacts {
    userId: string;
    /** ACTIVE department memberships of the person (ORG 7E: with the primary flag). */
    departmentMemberships: Array<{ departmentId: string; position: string | null; isPrimary?: boolean }>;
    /**
     * ORG 7E: departments where the person's membership is SUSPENDED, or ENDED (with its end date)
     * and not active again. Team paths in them lose department-derived access.
     */
    suspendedDepartmentIds?: Set<string>;
    endedDepartments?: Map<string, Date>;
    /** ORG 7E: when the person joined each team (TeamMembership.startDate), when recorded. */
    teamStartDates?: Map<string, Date>;
    /** ACTIVE, non-archived teams the person leads or belongs to. */
    teams: Array<{ id: string; leadId: string | null; memberIds: string[]; departmentId: string | null }>;
    /** ACTIVE team position records of the person, by team id. */
    teamPositions: Map<string, string>;
    tree: Map<string, DepartmentNodeLite>;
}

/**
 * One path per ACTIVE department membership (department and ancestors ACTIVE) and one per
 * ACTIVE team the person leads or belongs to (its department, if any, ACTIVE). An inactive or
 * archived link gives no path. Reporting lines and Team.managerIds are not positions.
 */
export function buildPaths(facts: PathFacts): OrgPath[] {
    const out: OrgPath[] = [];
    for (const m of facts.departmentMemberships) {
        const chain = departmentChain(m.departmentId, facts.tree);
        if (!chain) continue;
        const raw = String(m.position || 'MEMBER').toUpperCase();
        const position: OrgPosition = raw === 'HEAD' || raw === 'ASSISTANT_HEAD' ? raw : 'MEMBER';
        out.push({ kind: 'DEPARTMENT', departmentChain: chain, teamId: null, position, membership: m.isPrimary === undefined ? null : m.isPrimary ? 'PRIMARY' : 'SECONDARY' });
    }
    for (const team of facts.teams) {
        let chain: string[] = [];
        if (team.departmentId) {
            const resolved = departmentChain(team.departmentId, facts.tree);
            if (!resolved) continue;
            chain = resolved;
        }
        const isLead = team.leadId === facts.userId;
        const isMember = team.memberIds.includes(facts.userId);
        if (!isLead && !isMember) continue;
        const position: OrgPosition = isLead ? 'TEAM_LEAD'
            : facts.teamPositions.get(team.id) === 'TEAM_OPERATOR' ? 'TEAM_OPERATOR'
                : 'MEMBER';
        out.push({ kind: 'TEAM', departmentChain: chain, teamId: team.id, position, ...(departmentAccessOf(facts, team) ? {} : { departmentAccess: false }) });
    }
    return out;
}

/**
 * ORG 7E: whether a team path keeps department-derived access: not when the person's membership
 * in the team's department is SUSPENDED, or ENDED after they joined the team (or with no record
 * of when they joined). Teams without a department, and people never in that department, keep it.
 */
function departmentAccessOf(facts: PathFacts, team: { id: string; departmentId: string | null }): boolean {
    if (!team.departmentId) return true;
    if (facts.departmentMemberships.some((m) => m.departmentId === team.departmentId)) return true;
    if (facts.suspendedDepartmentIds?.has(team.departmentId)) return false;
    const ended = facts.endedDepartments?.get(team.departmentId);
    if (!ended) return true;
    const joined = facts.teamStartDates?.get(team.id);
    return Boolean(joined && joined.getTime() > ended.getTime());
}

/** The layers above one target (its parents), for the editor's inherited values and locks. */
export function parentLayersOf(set: PolicySet, path: OrgPath | null, ownKey: string, closest = false): Layer[] {
    if (closest) {
        const keys = closestKeys(path);
        const end = keys.indexOf(ownKey);
        // A department or team is not below a position: its people hold different ones.
        return keys.slice(0, end < 0 ? 0 : end)
            .filter((key) => ownKey.startsWith('POSITION:') || !key.startsWith('POSITION:'))
            .flatMap((key) => { const policy = set.byKey.get(key); return policy ? [layerOf(policy)] : []; });
    }
    const layers = layersFor(set, path);
    const index = layers.findIndex((layer) => layer.policy.key === ownKey);
    if (index >= 0) return layers.slice(0, index);
    // The target has no published policy yet: every layer that would come before it.
    return layers.filter((layer) => layerOrder(layer.policy.key, path) < layerOrder(ownKey, path));
}

/** Position of a key in the layer order of a path (see layersFor). */
function layerOrder(key: string, path: OrgPath | null): number {
    if (key === 'COMPANY') return 0;
    const chain = path?.departmentChain ?? [];
    if (key.startsWith('DEPARTMENT:')) return 1 + chain.indexOf(key.slice('DEPARTMENT:'.length)) / 1000;
    if (key.startsWith('TEAM:')) return 2;
    if (key.startsWith('POSITION:COMPANY:')) return 3;
    if (key.startsWith('POSITION:DEPARTMENT:')) return 4 + chain.indexOf(key.split(':')[2]) / 1000;
    return 5;
}

/** Resolves a list of layers (the parents of a target) for one permission. `closest`: the last rule wins. */
export function resolveLayers(layers: Layer[], permission: string, widest: ResourceScope, closest = false): { state: 'ALLOW' | 'DENY' | 'NONE'; scope: ResourceScope | null; origin: DecisionSource | null } {
    let scope: ResourceScope | null = null;
    let origin: DecisionSource | null = null;
    let state: 'ALLOW' | 'DENY' | 'NONE' = 'NONE';
    for (const layer of layers) {
        const rule = layer.policy.rules.get(permission);
        if (!rule || rule.state === 'INHERIT') continue;
        if (rule.state === 'DENY') {
            if (!closest) return { state: 'DENY', scope: null, origin: sourceOf(layer, rule, null) };
            state = 'DENY'; scope = null; origin = sourceOf(layer, rule, null);
            continue;
        }
        const requested = rule.scope && scopeRank(rule.scope) <= scopeRank(widest) ? rule.scope : widest;
        scope = scope && !closest ? narrower(scope, requested) : requested;
        state = 'ALLOW';
        origin = sourceOf(layer, rule, scope);
    }
    return { state, scope, origin };
}
