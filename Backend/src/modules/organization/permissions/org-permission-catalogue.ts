/**
 * The organization permission catalogue (ORG 5D): what an organization policy may configure.
 *
 * Built from the existing permission catalogue (permissions/permission-catalogue.ts); nothing is
 * redefined here. A permission is EDITABLE in organization policies only when:
 *   - the backend checks it (catalogue status ACTIVE or RULE_GATED), and
 *   - the organization layer is integrated at its decision point (ORG_INTEGRATIONS below).
 * Every other permission is listed with its status and stays read-only: an inactive key is never
 * activated silently by being shown here.
 *
 * Manager permissions (MANAGER_*) are governed by manager assignments (ManagerPermission) and the
 * manager scope; they are listed read-only for the same reason.
 */
import { permissionCatalogue, PermissionDefinition } from '../../permissions/permission-catalogue';
import { REPORT_SWITCHES } from '../../manager/constants/report.constants';
import { UNIT_SWITCHES } from '../units/unit.permissions';
import { SUPPORTED_MODULES } from '../../companyadmin/module-access/module-access.constants';
import { getRuleMode } from '../../access-control/access-rules';
import { RESOURCE_SCOPES, ResourceScope } from './org-permission.types';

export const ORG_PERMISSIONS_RULE = 'organization-permissions' as const;

export interface OrgIntegration {
    /** Scopes an ALLOW may carry (narrowest first). General permissions only support COMPANY. */
    scopes: readonly ResourceScope[];
    /**
     * `GENERAL`: decided without a record. `PROJECT`: decided per project (tasks: their project).
     * `UNIT` (ORG 6G): decided per organization unit (the source and destination department or team).
     */
    resource: 'GENERAL' | 'PROJECT' | 'UNIT';
    /** ORG 6G: an organization capability (not a session permission; never added to effectivePermissions). */
    capability?: boolean;
    /** Where the organization decision is applied. */
    enforcedAt: string[];
    /** A resource scope only takes effect where this rule is enforced (the record check is rule-gated). */
    resourceRule?: 'project-write' | 'task-write' | 'member-permissions';
    /** Only an On / Off switch (access-switches.service.ts): checked while the company uses the switches, never a session permission. */
    switchOnly?: boolean;
}

const ALL_SCOPES = RESOURCE_SCOPES;
const PROJECT_SCOPES: readonly ResourceScope[] = ['ASSIGNED', 'TEAM', 'DEPARTMENT', 'DEPARTMENT_AND_DESCENDANTS', 'COMPANY'];
/** ORG 6G: organization units a delegated capability can reach (never the whole company). */
const UNIT_SCOPES: readonly ResourceScope[] = ['TEAM', 'DEPARTMENT', 'DEPARTMENT_AND_DESCENDANTS'];

/** Permissions whose decision point reads organization policies (organization-permission-engine.ts). */
export const ORG_INTEGRATIONS: Record<string, OrgIntegration> = {
    PROJECT_CREATE: { scopes: ['COMPANY'], resource: 'GENERAL', enforcedAt: ['authorizePermissions (POST /company/projects)', 'ProjectAccessService.canCreate'] },
    PROJECT_UPDATE: { scopes: ALL_SCOPES, resource: 'PROJECT', resourceRule: 'project-write', enforcedAt: ['authorizePermissions (project routes)', 'ProjectAccessService EDIT / MANAGE'] },
    PROJECT_DELETE: { scopes: ALL_SCOPES, resource: 'PROJECT', resourceRule: 'project-write', enforcedAt: ['ProjectAccessService DELETE'] },
    TASK_CREATE: { scopes: PROJECT_SCOPES, resource: 'PROJECT', resourceRule: 'task-write', enforcedAt: ['TaskAccessService CREATE'] },
    TASK_UPDATE: { scopes: ALL_SCOPES, resource: 'PROJECT', resourceRule: 'task-write', enforcedAt: ['TaskAccessService EDIT / WORK'] },
    TASK_ASSIGN: { scopes: ALL_SCOPES, resource: 'PROJECT', resourceRule: 'task-write', enforcedAt: ['TaskAccessService ASSIGN'] },
    TASK_DELETE: { scopes: ALL_SCOPES, resource: 'PROJECT', resourceRule: 'task-write', enforcedAt: ['TaskAccessService DELETE'] },
    QUICK_MEETING_CREATE: { scopes: ['COMPANY'], resource: 'GENERAL', resourceRule: 'member-permissions', enforcedAt: ['MemberPermissionService.holds (quick meetings)'] },
    // Checked only by the On / Off switches; until a company starts them these actions stay as they were.
    MEETING_CREATE: { scopes: ['COMPANY'], resource: 'GENERAL', switchOnly: true, enforcedAt: ['POST /company/calendar/events'] },
    MEETING_UPDATE: { scopes: ['COMPANY'], resource: 'GENERAL', switchOnly: true, enforcedAt: ['PUT/PATCH /company/calendar/events/:id', 'POST /meetings/:id/reschedule/propose'] },
    MEETING_DELETE: { scopes: ['COMPANY'], resource: 'GENERAL', switchOnly: true, enforcedAt: ['DELETE /company/calendar/events/:id', 'POST /meetings/:id/cancel'] },
    REPORT_EXPORT: { scopes: ['COMPANY'], resource: 'GENERAL', switchOnly: true, enforcedAt: ['GET /company/detailed-monitoring/employees/:id/export'] },
    ...Object.fromEntries(REPORT_SWITCHES.map((r): [string, OrgIntegration] => [r.key, { scopes: ['COMPANY'], resource: 'GENERAL', switchOnly: true, enforcedAt: ['ReportAccessService'] }])),
    ...Object.fromEntries(UNIT_SWITCHES.map((u): [string, OrgIntegration] => [u.key, { scopes: ['COMPANY'], resource: 'GENERAL', switchOnly: true, enforcedAt: ['UnitAccess'] }])),
    // ORG 6G: delegated transfer capabilities. Never held by default (no policy = nobody); only an
    // explicit ALLOW in a published policy gives them, checked at BOTH the source and the
    // destination unit (OrgTransferAuthorization). Company Admins do not need them.
    ORG_TRANSFER_WITHIN_DEPARTMENT: { scopes: UNIT_SCOPES, resource: 'UNIT', capability: true, enforcedAt: ['OrgTransferService (employee transfers inside one department)'] },
    ORG_TRANSFER_BETWEEN_TEAMS: { scopes: UNIT_SCOPES, resource: 'UNIT', capability: true, enforcedAt: ['OrgTransferService (employee moves between teams)'] },
    ORG_MANAGE_OPERATORS: { scopes: UNIT_SCOPES, resource: 'UNIT', capability: true, enforcedAt: ['OrgTransferService (operator transfers and operator swaps)'] },
    // ORG 9: deciding approval requests as a department head / team lead approver. Never held by a
    // position alone: a workflow names the approver role, and the resolved person must also hold
    // this explicit capability for the request's unit (or receive it through a delegation).
    ORG_APPROVE_REQUESTS: { scopes: UNIT_SCOPES, resource: 'UNIT', capability: true, enforcedAt: ['OrgApprovalService (approver eligibility for department head / team lead stages)'] },
    // ORG 9: submitting organization requests for approval (requests never execute without approval).
    ORG_REQUEST_CROSS_DEPARTMENT_TRANSFER: { scopes: UNIT_SCOPES, resource: 'UNIT', capability: true, enforcedAt: ['OrgApprovalService (submit transfer requests at source and destination)'] },
    ORG_REQUEST_TEAM_LEAD_REPLACEMENT: { scopes: UNIT_SCOPES, resource: 'UNIT', capability: true, enforcedAt: ['OrgApprovalService (submit team leadership requests)'] },
    ORG_REQUEST_MEMBERSHIP_CHANGE: { scopes: UNIT_SCOPES, resource: 'UNIT', capability: true, enforcedAt: ['OrgApprovalService (submit department membership requests)'] },
};

/** ORG 6G: capabilities that depended on approval workflows. ORG 9 implemented them (ORG_INTEGRATIONS); none remain read-only. */
export const ORG_APPROVAL_CAPABILITIES: Array<{ key: string; label: string; action: string }> = [];

const CAPABILITY_LABELS: Record<string, { label: string; action: string }> = {
    ORG_TRANSFER_WITHIN_DEPARTMENT: { label: 'Transfer members within department', action: 'Transfer' },
    ORG_TRANSFER_BETWEEN_TEAMS: { label: 'Transfer members between teams', action: 'Transfer' },
    ORG_MANAGE_OPERATORS: { label: 'Manage operator assignments', action: 'Manage' },
    ORG_APPROVE_REQUESTS: { label: 'Approve organization requests', action: 'Approve' },
    ORG_REQUEST_CROSS_DEPARTMENT_TRANSFER: { label: 'Request transfers (approval required)', action: 'Request' },
    ORG_REQUEST_TEAM_LEAD_REPLACEMENT: { label: 'Request team leadership changes (approval required)', action: 'Request' },
    ORG_REQUEST_MEMBERSHIP_CHANGE: { label: 'Request department membership changes (approval required)', action: 'Request' },
};

export const isOrgCapability = (key: string): boolean => Boolean(ORG_INTEGRATIONS[key]?.capability);

/** Permissions that exist only as On / Off switches. */
export const SWITCH_ONLY_PERMISSIONS = Object.keys(ORG_INTEGRATIONS).filter((k) => ORG_INTEGRATIONS[k].switchOnly);
export const ORG_EDITABLE_PERMISSIONS = Object.keys(ORG_INTEGRATIONS).filter((k) => !ORG_INTEGRATIONS[k].switchOnly);

/** ORG 7E: how a permission is resolved (record-level permissions cap secondary-department grants). */
export const resolveOptionsFor = (key: string): { resourceScoped: boolean; unitScoped: boolean; general: boolean } => ({
    general: ORG_INTEGRATIONS[key]?.resource === 'GENERAL',
    resourceScoped: ORG_INTEGRATIONS[key]?.resource === 'PROJECT',
    unitScoped: ORG_INTEGRATIONS[key]?.resource === 'UNIT',
});

/**
 * ORG 8: permissions a temporary delegation may carry: organization-integrated permissions and
 * capabilities only (protected administrative authority is never among them). Request
 * capabilities are excluded: a delegate never submits on someone else's behalf.
 */
export const DELEGABLE_PERMISSIONS: string[] = ORG_EDITABLE_PERMISSIONS.filter((k) => !k.startsWith('ORG_REQUEST_'));
export const isOrgEditable = (key: string): boolean => Object.prototype.hasOwnProperty.call(ORG_INTEGRATIONS, key);

/** Modules shown in the policy editor, with their Module Access key and catalogue module names. */
export const ORG_MODULES: Array<{ key: string; label: string; moduleKey: string | null; catalogueModules: string[]; note?: string }> = [
    { key: 'dashboard', label: 'Dashboard', moduleKey: 'dashboard', catalogueModules: ['Dashboard'] },
    { key: 'projects', label: 'Projects', moduleKey: 'projects', catalogueModules: ['Projects'] },
    { key: 'tasks', label: 'Tasks', moduleKey: 'tasks', catalogueModules: ['Tasks'] },
    { key: 'meetings', label: 'Meetings & Quick Meetings', moduleKey: 'meetings', catalogueModules: ['Meetings'] },
    { key: 'calendar', label: 'Calendar', moduleKey: 'calendar', catalogueModules: ['Calendar'] },
    { key: 'teams', label: 'Teams', moduleKey: null, catalogueModules: ['Teams'] },
    { key: 'employees', label: 'Employees', moduleKey: null, catalogueModules: ['Employees'] },
    { key: 'chat', label: 'Chat', moduleKey: 'chat', catalogueModules: [], note: 'Controlled by Module Access only; no action-level permission is enforced.' },
    { key: 'files', label: 'Files & Dropbox', moduleKey: 'dropbox', catalogueModules: [], note: 'Controlled by Module Access only; no action-level permission is enforced.' },
    { key: 'timesheets', label: 'Timesheets', moduleKey: 'timesheet', catalogueModules: ['Timesheets'] },
    { key: 'attendance', label: 'Attendance', moduleKey: 'attendance', catalogueModules: ['Attendance'] },
    { key: 'leave', label: 'Leave', moduleKey: 'leave', catalogueModules: ['Leave'] },
    { key: 'shifts', label: 'Shifts', moduleKey: 'shifts', catalogueModules: [], note: 'Controlled by Module Access only; no action-level permission is enforced.' },
    { key: 'monitoring', label: 'Live & Detailed Monitoring', moduleKey: 'live-monitoring', catalogueModules: ['Monitoring'] },
    { key: 'reports', label: 'Reports', moduleKey: 'reports', catalogueModules: ['Reports'] },
    { key: 'reviews', label: 'User Reviews', moduleKey: 'user-reviews', catalogueModules: ['Reviews'] },
    { key: 'status-updates', label: 'Status Updates', moduleKey: 'status-updates', catalogueModules: [], note: 'Reviewed by Company Admins (rule admin-endpoints); not configurable per organization yet.' },
    { key: 'manager', label: 'Manager Workspace', moduleKey: 'manager', catalogueModules: [], note: 'Manager permissions come from manager assignments; listed read-only.' },
    { key: 'notifications', label: 'Notifications', moduleKey: null, catalogueModules: ['Notifications'] },
    { key: 'administration', label: 'Administration', moduleKey: null, catalogueModules: ['Administration'] },
    { key: 'organization', label: 'Organization transfers', moduleKey: null, catalogueModules: ['Organization'], note: 'Delegated transfer, request and approval capabilities. Nobody holds them unless a published policy allows them; checked at the units concerned. Requests always go through approval workflows.' },
];

export type OrgPermissionAvailability = 'EDITABLE' | 'EDITABLE_RULE_PENDING' | 'READ_ONLY';

export interface OrgCatalogueEntry {
    key: string;
    label: string;
    module: string;
    action: string;
    kind: 'MEMBER' | 'MANAGER';
    status: PermissionDefinition['status'];
    availability: OrgPermissionAvailability;
    /** Why it cannot be edited, or what must hold for a saved rule to take effect. */
    availabilityNote: string | null;
    supportedScopes: ResourceScope[];
    resource: 'GENERAL' | 'PROJECT' | 'UNIT' | null;
    enforcedAt: string[];
    requires: string[];
    sensitive: boolean;
    defaultOn: boolean;
    /** Whether the backend applies a saved organization rule for it right now. */
    enforcedNow: boolean;
}

export interface OrgCatalogue {
    rolloutMode: string;
    modules: Array<{ key: string; label: string; moduleKey: string | null; moduleName: string | null; note: string | null; permissions: OrgCatalogueEntry[] }>;
    permissions: OrgCatalogueEntry[];
    scopes: readonly ResourceScope[];
}

const READ_ONLY_NOTES: Record<string, string> = {
    NOT_CHECKED: 'Stored but not checked by any endpoint; visibility comes from modules and relationships.',
    MODULE_CONTROLLED: 'Controlled through Module Access, not per action.',
    NOT_IMPLEMENTED: 'No operation exists to connect this permission to.',
};

/** The catalogue as the policy editor shows it, for one company's rollout mode. */
export function orgPermissionCatalogue(companyId?: string): OrgCatalogue {
    const { permissions } = permissionCatalogue();
    const rolloutMode = getRuleMode(ORG_PERMISSIONS_RULE, companyId);
    const entries: OrgCatalogueEntry[] = permissions.map((def) => {
        const integration = ORG_INTEGRATIONS[def.key];
        let availability: OrgPermissionAvailability = 'READ_ONLY';
        let note: string | null = null;
        if (def.kind === 'MANAGER') {
            note = 'Granted through manager assignments and the manager scope, not organization policies.';
        } else if (integration?.switchOnly) {
            note = 'Turned on or off on the On / Off screen.';
        } else if (!integration) {
            note = READ_ONLY_NOTES[def.status] ?? (def.key === 'USER_PERMISSIONS_MANAGE'
                ? 'Protected administrative permission: Company Admins only.'
                : 'Not integrated with organization policies yet.');
        } else if (def.status === 'ACTIVE' || def.status === 'RULE_GATED') {
            const ruleOk = !integration.resourceRule || getRuleMode(integration.resourceRule) === 'enforce';
            availability = ruleOk ? 'EDITABLE' : 'EDITABLE_RULE_PENDING';
            if (!ruleOk) note = `Saved rules apply to records only once rule ${integration.resourceRule} is enforced; until then only the general check uses them.`;
        } else {
            note = READ_ONLY_NOTES[def.status] ?? null;
        }
        const editable = availability !== 'READ_ONLY';
        return {
            key: def.key,
            label: def.label,
            module: def.module,
            action: def.action,
            kind: def.kind,
            status: def.status,
            availability,
            availabilityNote: note,
            supportedScopes: editable ? [...integration!.scopes] : [],
            resource: integration?.resource ?? null,
            enforcedAt: editable ? integration!.enforcedAt : def.enforcedAt,
            requires: def.requires,
            sensitive: Boolean(def.sensitive),
            defaultOn: Boolean(def.defaultOn),
            enforcedNow: editable && rolloutMode === 'enforce',
        };
    });
    // ORG 6G: organization capabilities (not in the member permission catalogue).
    for (const [key, meta] of Object.entries(CAPABILITY_LABELS)) {
        const integration = ORG_INTEGRATIONS[key];
        entries.push({
            key, label: meta.label, module: 'Organization', action: meta.action, kind: 'MEMBER', status: 'ACTIVE' as PermissionDefinition['status'],
            availability: 'EDITABLE', availabilityNote: 'Not held by anyone unless allowed here. Company Admins can always transfer directly.',
            supportedScopes: [...integration.scopes], resource: 'UNIT', enforcedAt: integration.enforcedAt, requires: [], sensitive: true, defaultOn: false,
            enforcedNow: rolloutMode === 'enforce',
        });
    }
    for (const cap of ORG_APPROVAL_CAPABILITIES) {
        entries.push({
            key: cap.key, label: cap.label, module: 'Organization', action: cap.action, kind: 'MEMBER', status: 'NOT_IMPLEMENTED' as PermissionDefinition['status'],
            availability: 'READ_ONLY', availabilityNote: 'Needs approval workflows (a later phase). Not available yet.',
            supportedScopes: [], resource: null, enforcedAt: [], requires: [], sensitive: true, defaultOn: false, enforcedNow: false,
        });
    }
    const byModule = new Map<string, OrgCatalogueEntry[]>();
    for (const entry of entries) {
        const list = byModule.get(entry.module) ?? [];
        list.push(entry);
        byModule.set(entry.module, list);
    }
    const modules = ORG_MODULES.map((m) => {
        const mod = m.moduleKey ? SUPPORTED_MODULES.find((s) => s.key === m.moduleKey) : undefined;
        return {
            key: m.key,
            label: m.label,
            moduleKey: m.moduleKey,
            moduleName: mod?.name ?? null,
            note: m.note ?? null,
            permissions: m.catalogueModules.flatMap((name) => byModule.get(name) ?? []),
        };
    });
    return { rolloutMode, modules, permissions: entries, scopes: RESOURCE_SCOPES };
}

/** Rejects rules for permissions or scopes the organization layer does not support. */
export function unsupportedRules(rules: Array<{ permission: string; state: string; scope?: string | null }>): Array<{ permission: string; reason: 'NOT_EDITABLE' | 'SCOPE_NOT_SUPPORTED' }> {
    const out: Array<{ permission: string; reason: 'NOT_EDITABLE' | 'SCOPE_NOT_SUPPORTED' }> = [];
    for (const rule of rules) {
        const integration = ORG_INTEGRATIONS[rule.permission];
        if (!integration) { out.push({ permission: rule.permission, reason: 'NOT_EDITABLE' }); continue; }
        if (rule.state === 'ALLOW' && rule.scope && !integration.scopes.includes(rule.scope as ResourceScope)) {
            out.push({ permission: rule.permission, reason: 'SCOPE_NOT_SUPPORTED' });
        }
    }
    return out;
}

/** The widest scope a permission supports (an ALLOW without a scope). */
export const widestScope = (permission: string): ResourceScope => {
    const scopes = ORG_INTEGRATIONS[permission]?.scopes ?? ['COMPANY'];
    return scopes[scopes.length - 1];
};
