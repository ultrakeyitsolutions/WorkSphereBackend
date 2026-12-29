/**
 * Permission Simulator and Access Impact Analysis (ORG 11): shared vocabulary. The web and mobile
 * contract files (org-simulator.contract.ts) describe the same shapes.
 *
 * A simulation is READ ONLY. A hypothetical scenario is an in-memory overlay on the person's real
 * organizational paths, individual overrides and the published policy set; the decision is then
 * made by the existing resolver (org-permission-resolver: resolveOrg / holdGeneral /
 * holdForResource / finalHold) and, for records, by ProjectAccessService / TaskAccessService with
 * a copied actor. Nothing is stored, cached, published, executed, notified or issued.
 */

export const SIMULATION_MODES = ['ENFORCED', 'PROPOSED_POLICY', 'HYPOTHETICAL'] as const;
export type SimulationMode = (typeof SIMULATION_MODES)[number];

export type RolloutLabel = 'OFF' | 'SHADOW' | 'ENFORCE';

export const SIM_POSITIONS = ['HEAD', 'ASSISTANT_HEAD', 'TEAM_LEAD', 'TEAM_OPERATOR', 'MEMBER'] as const;
export type SimPosition = (typeof SIM_POSITIONS)[number];

export interface UnitRef { kind: 'DEPARTMENT' | 'TEAM'; id: string }

/** One hypothetical change. Applied in order (combined scenarios). */
export type SimulationChange =
    | { kind: 'CHANGE_POSITION'; unit: UnitRef; position: SimPosition }
    | { kind: 'ADD_MEMBERSHIP'; departmentId: string; primary: boolean; position?: SimPosition | null }
    | { kind: 'REMOVE_MEMBERSHIP'; departmentId: string }
    | { kind: 'SUSPEND_MEMBERSHIP'; departmentId: string }
    | { kind: 'CHANGE_PRIMARY'; departmentId: string; previousPrimary: 'KEEP_AS_SECONDARY' | 'END' }
    | { kind: 'DEPARTMENT_TRANSFER'; fromDepartmentId: string; toDepartmentId: string; position?: SimPosition | null }
    | { kind: 'TEAM_TRANSFER'; teamId: string; toDepartmentId: string }
    | { kind: 'JOIN_TEAM'; teamId: string; position: SimPosition }
    | { kind: 'LEAVE_TEAM'; teamId: string }
    | { kind: 'INDIVIDUAL'; grant: string[]; revoke: string[]; clear: string[] }
    | { kind: 'POLICY'; target: { targetType: string; targetId?: string | null; position?: string | null; contextType?: string | null }; rules?: Array<{ permission: string; state: 'ALLOW' | 'DENY' | 'INHERIT'; scope?: string | null }> | null; useDraft?: boolean }
    | { kind: 'DELEGATION'; sourceCompanyMemberId: string; type: string; departmentId?: string | null; teamId?: string | null; permissions: string[]; resourceScope?: string | null }
    | { kind: 'END_DELEGATION'; delegationId: string }
    | { kind: 'REPLACE_LEADER'; unit: UnitRef; position: 'HEAD' | 'TEAM_LEAD' };

export type ChangeKind = SimulationChange['kind'];

export interface SimulationRequest {
    companyMemberId: string;
    mode: SimulationMode;
    changes: SimulationChange[];
    /** A record check (project or task). Without one, record-level permissions are general answers. */
    resource?: { projectId?: string | null; taskId?: string | null } | null;
    /** A unit to read record-level answers for ("a record of this department / team"). */
    context?: { departmentId?: string | null; teamId?: string | null } | null;
    /** Future evaluation date (projection from known scheduled delegations). */
    at?: string | null;
}

export type Difference = 'GAINED' | 'LOST' | 'UNCHANGED' | 'SCOPE_EXPANDED' | 'SCOPE_REDUCED';

export interface ExplanationLayer {
    layer: 'MEMBERSHIP' | 'SUBSCRIPTION' | 'MODULE' | 'COMPANY' | 'DEPARTMENT' | 'PARENT_DEPARTMENT' | 'SUB_DEPARTMENT' | 'TEAM' | 'POSITION'
        | 'ROLE' | 'INDIVIDUAL' | 'DELEGATION' | 'OWNERSHIP' | 'ASSIGNMENT' | 'CONFIDENTIALITY' | 'FINAL';
    outcome: 'ALLOW' | 'DENY' | 'NONE' | 'PASS' | 'FAIL' | 'INFO';
    label: string;
    scope: string | null;
    revision: number | null;
    expiresAt: string | null;
    reason: string;
}

export interface AccessSide {
    allowed: boolean;
    scope: string | null;
    organization: 'HELD' | 'NOT_HELD' | 'NONE';
    existing: boolean;
    individual: 'GRANTED' | 'REVOKED' | null;
    source: string;
}

export interface PermissionComparison {
    permission: string;
    label: string;
    module: string | null;
    recordSpecific: boolean;
    /** A record-level permission evaluated without a selected record: a general answer only. */
    needsRecord: boolean;
    current: AccessSide;
    simulated: AccessSide;
    difference: Difference;
    conflicts: string[];
    explanation: { current: ExplanationLayer[]; simulated: ExplanationLayer[] };
    /** What is applied today under the current rollout (never the simulated answer). */
    appliedNow: boolean;
}

export interface SimulationSummary { gained: number; lost: number; unchanged: number; scopeExpanded: number; scopeReduced: number; conflicts: number }

export interface ScenarioCatalogueEntry { id: number; key: string; label: string; supported: 'SUPPORTED' | 'PARTIAL' | 'UNSUPPORTED'; changeKinds: ChangeKind[]; note: string | null }
