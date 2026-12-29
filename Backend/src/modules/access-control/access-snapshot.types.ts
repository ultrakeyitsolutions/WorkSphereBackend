/**
 * The unified access snapshot (PR 11): what the signed-in person may generally see and do in the
 * company of their session, for application start-up, navigation and button availability.
 *
 * It is a description of decisions made elsewhere (CompanyActorService, AccessControlService,
 * ModuleAccessService, FeatureAvailabilityService, the Manager Workspace evaluation), never a
 * grant. Every endpoint keeps its own authorization, and per-record flags (canEdit, canManage,
 * canDelete, canAssign, canUpdateStatus, canComment, canCreateTask) still come with the records.
 *
 * Compatibility contract for clients:
 *   - A key that is missing (module, feature, capability, permission) is NOT available.
 *   - An unknown `schemaVersion` (newer than the client knows) is ignored, and the client keeps
 *     its previous data sources.
 *   - A snapshot whose identity is not the session's (user, company) is discarded.
 *   - After `expiresAt` it must be fetched again before it is relied on.
 */
import type { RuleMode } from './access-rules';

export const ACCESS_SNAPSHOT_SCHEMA_VERSION = 1 as const;

/** How long a snapshot may be used without asking again, unless something sooner ends access. */
export const ACCESS_SNAPSHOT_TTL_SECONDS = 60;

/**
 * Why something is not available, in categories a screen can act on. `reason` keeps the
 * existing endpoint code for compatibility.
 */
export type SnapshotRestriction =
    | 'SUBSCRIPTION_INACTIVE'          // the company's subscription is not valid
    | 'PLAN_NOT_INCLUDED'              // the subscription does not include it
    | 'CONFIGURATION_MISSING'          // the plan feature has no definition yet
    | 'CONFIGURATION_UNAVAILABLE'      // company settings could not be read (temporarily)
    | 'COMPANY_FEATURE_DISABLED'       // switched off by the Company Admin for the company
    | 'MODULE_RESTRICTED'              // switched off for this person (Module Access)
    | 'PERMISSION_REQUIRED'            // a role or member permission is missing or revoked
    | 'ROLE_REQUIRED'                  // reserved to Company Admins
    | 'MANAGER_SUSPENDED'
    | 'NOT_A_MANAGER'
    | 'WORKSPACE_NOT_GRANTED'          // the Manager Workspace module was not granted
    | 'MEMBERSHIP_INACTIVE'
    | 'QUOTA_REACHED'
    | 'NOT_AVAILABLE'                  // refused for another reason (see `reason`)
    | 'LOOKUP_FAILED';                 // could not be decided now: treated as not available

export interface SnapshotAvailability {
    available: boolean;
    /** Only when not available. */
    restriction?: SnapshotRestriction;
    /** The existing reason code (as /access/features, /access/capabilities, /manager-access/me). */
    reason?: string;
    /** Plain text for the person; never plan names, prices or internal details. */
    message?: string;
}

export interface SnapshotModule extends SnapshotAvailability {
    /** The screen state (as /access/features): ENABLED, DISABLED_BY_COMPANY, … */
    state: string;
    /** Company features only: the display name (module names are in `modulesMetadata`). */
    label?: string;
}

export interface SnapshotCapability {
    allowed: boolean;
    restriction?: SnapshotRestriction;
    reason?: string;
    message?: string;
    /**
     * True when this is a general answer only: acting on a particular record needs that record's
     * own authorization (its per-record flag, and the endpoint's check). A general `allowed` never
     * means every record may be changed.
     */
    requiresResource?: true;
}

export interface AccessSnapshot {
    schemaVersion: typeof ACCESS_SNAPSHOT_SCHEMA_VERSION;
    /** Changes whenever any decision below changes. */
    revision: string;
    /** Per section, so a client can tell what changed. Content hashes, not database counters. */
    revisions: {
        membership: string;
        permissions: string;
        configuration: string;
        manager: string;
        subscription: string;
    };
    rollout: { mode: RuleMode };
    /** False when a section could not be read: its entries are then not available (never granted). */
    complete: boolean;
    generatedAt: string;
    expiresAt: string;
    refreshAfterSeconds: number;

    /** The verified identity of the session (from the token and the database, never the request). */
    identity: {
        userId: string;
        companyId: string;
        /** The role the server uses for this session in this company. */
        role: string;
        memberType: string | null;
        membershipActive: boolean;
        isCompanyAdmin: boolean;
        isSuperAdmin: boolean;
        impersonating: boolean;
    };
    /** Scoped relationships: a hint for navigation only; the server checks each team or project. */
    relationships: { leadsTeam: boolean };
    permissions: {
        /** Company Admin roles: every member permission check passes (as authorizePermissions). */
        all: boolean;
        keys: string[];
        /** Revoked for this person in this company (to explain a refusal). */
        revoked: string[];
    };
    modules: Record<string, SnapshotModule>;
    features: Record<string, SnapshotModule>;
    capabilities: Record<string, SnapshotCapability>;
    manager: {
        isManager: boolean;
        isSuspended: boolean;
        workspace: SnapshotAvailability;
        /** What the workspace allows (empty when closed). */
        permissions: string[];
        /** Active manager permissions held outside the workspace (meetings, calendar). */
        heldPermissions: string[];
        inactive: string[];
        /** Workspace sections whose route permission is held (empty when closed). */
        sections: string[];
        /** Counts only; the scope itself stays on the server. */
        scope: { teams: number; projects: number; employees: number };
    };
    subscription: {
        active: boolean;
        canManageBilling: boolean;
        /** Company Admins only. */
        state?: string;
        inGrace?: boolean;
    };
}
