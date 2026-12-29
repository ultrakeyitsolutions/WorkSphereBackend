/**
 * Organization permission holds for one record (ORG 5C), shared by ProjectAccessService and
 * TaskAccessService. Pure: everything comes from the actor and relations already loaded.
 *
 * `held`     the person holds the permission for this record (individual revocation, then the
 *            organization decision for this record, then the existing answer)
 * `covers`   an organization grant covers this record through its scope: it stands in for the
 *            relationship that would otherwise be needed (in charge, member…). Never for clients,
 *            never for a confidential record outside OWN / ASSIGNED (org-permission-resolver.ts).
 * `explicit` held through an individual grant (the existing "explicitly granted" relationship rule)
 *
 * With `useOrg` false (rule organization-permissions off or shadow) the answer is exactly the
 * existing one: `holds` / `explicitly` as ProjectAccessService defined them.
 */
import type { OrgDecision, ResourceOrgContext } from '../organization/permissions/org-permission.types';
import { covers as reachesRecord, finalHold, holdForResource, holdGeneral, type ResourceHold } from '../organization/permissions/org-permission-resolver';
import type { RuleMode } from './access-rules';

export interface ActorOrgFacts {
    mode: RuleMode;
    decisions: Map<string, OrgDecision>;
    /** The permission set before organization policies (role + default-on + individual). */
    legacyEffective: Set<string>;
}

interface ActorLike {
    isClient: boolean;
    effective: Set<string>;
    granted: Set<string>;
    revoked?: Set<string>;
    org?: ActorOrgFacts;
}

export interface Hold {
    held: boolean;
    covers: boolean;
    explicit: boolean;
    /** The organization's own answer for this record (null: not consulted). */
    org: ResourceHold | null;
}

export function holdsFor(
    actor: ActorLike,
    orgContexts: Map<string, ResourceOrgContext> | undefined,
    projectId: string,
    useOrg: boolean,
): (permission: string) => Hold {
    return (permission: string): Hold => {
        const base = useOrg && actor.org ? actor.org.legacyEffective : actor.effective;
        const legacy = base.has(permission) && (!actor.isClient || actor.granted.has(permission));
        const decision = useOrg ? actor.org?.decisions.get(permission) : undefined;
        if (!decision) return { held: legacy, covers: false, explicit: legacy && actor.granted.has(permission), org: null };
        const ctx = orgContexts?.get(projectId);
        const org = ctx ? holdForResource(decision, ctx) : holdGeneral(decision);
        const held = finalHold({
            org, legacy, revoked: actor.revoked?.has(permission) ?? false, isClient: actor.isClient,
            individual: Boolean(decision.closest) && actor.granted.has(permission),
        });
        // An On without a scope is held on every record but only stands in for the relationship where it reaches.
        const reaches = !decision.closest || !ctx || decision.grants.some((grant) => reachesRecord(grant, ctx));
        return { held, covers: held && org === 'HELD' && reaches && !actor.isClient, explicit: held && actor.granted.has(permission), org };
    };
}
