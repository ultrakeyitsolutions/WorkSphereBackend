/**
 * The simple On / Off screen: one switch per action or page, for a department, a team or one person.
 *
 * Nothing new is stored for permissions: a department's or team's switch is a rule of its published
 * policy (OrgPermissionPolicyService.publishChange, with history and restore), a person's switch is
 * their individual grant or revocation. Page switches live next to Module Access.
 *
 * "Closest setting wins" (person → team → department → company) starts per company, when a Company
 * Admin turns it on after seeing who gains or loses access. Until then nothing here changes anything.
 * What the plan, Feature Controls or a confidential project blocks stays blocked whatever is On.
 */
import { Types } from 'mongoose';
import { User } from '../../users/user.model';
import { Team } from '../../teams/team.model';
import { AuditLog } from '../../audit-logs/audit-log.model';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { getRuleMode } from '../../access-control/access-rules';
import { MembershipPermissionService } from '../../access-control/membership-permissions.service';
import { CompanyActorService } from '../../access-control/actor.service';
import { inactiveManagerPermissions, MANAGER_BASELINE_PERMISSIONS, MANAGER_IDENTITY_RULE, MANAGER_MEMBER_TYPE } from '../../access-control/manager-identity';
import { ManagerPermissionGate } from '../../access-control/manager-permission-gate';
import { managerMay, REPORT_SWITCHES } from '../../manager/constants/report.constants';
import { UNIT_SWITCHES } from '../units/unit.permissions';
import { CompanyMember } from '../../companyadmin/invitations/company-member.model';
import { DEFAULT_MANAGER_PERMISSIONS } from '../../manager/constants/manager.constants';
import { ManagerPermission } from '../../manager/models/manager-permission.model';
import { ManagerAssignmentService } from '../../manager/services/manager-assignment.service';
import { evaluateManagerWorkspace } from '../../manager/services/manager-workspace-access';
import { permissionCatalogue } from '../../permissions/permission-catalogue';
import { isAdminRoleName } from '../../permissions/effective-permissions';
import { ModuleAccessService, resolveOverrideState } from '../../companyadmin/module-access/module-access.service';
import { groupModuleSet, groupModuleState } from '../../companyadmin/module-access/module-group-access';
import type { IGroupModuleOverride, ModuleKey } from '../../companyadmin/module-access/module-access.types';
import { OrgPermissionEngine } from './org-permission-engine';
import { ORG_INTEGRATIONS, resolveOptionsFor, widestScope } from './org-permission-catalogue';
import { finalHold, holdGeneral, parentLayersOf, resolveLayers, resolveOrg } from './org-permission-resolver';
import { OrgPermissionPolicyService, fail, type PolicyActor, type TargetInfo } from './org-permission-policy.service';
import type { OrgPath, OrgPrecedence, PolicyRule, PolicySet } from './org-permission.types';

export type SwitchValue = 'ON' | 'OFF' | 'DEFAULT';
/** MANAGER: a manager permission (ManagerPermission record), only for one person. */
export type SwitchKind = 'ACTION' | 'PAGE' | 'MANAGER';
export interface SwitchTarget { targetType: 'DEPARTMENT' | 'TEAM' | 'MEMBER'; targetId: string }
export interface SwitchChange {
    kind: SwitchKind; key: string; value: SwitchValue;
    /** Undo: put these settings back instead of replacing the ones inside. */
    restore?: InsideSetting[];
}
/** The own setting of a group or person inside a department or team. */
export type InsideSetting = { targetKey?: string; userId?: string; value: 'ON' | 'OFF'; scope?: string | null };
/** Settings inside the target that change together with it. */
interface InsideChange { groups: Array<{ targetKey: string; rule: PolicyRule }>; people: Array<{ person: Person; value: SwitchValue }>; replaced: InsideSetting[] }

/** The actions on the screen. `defaultOn`: what people can do when nobody has set anything. */
export interface SwitchAction {
    key: string; label: string; help: string; group: string; page?: ModuleKey; defaultOn: boolean;
    /** Organization capability: given to a department or team, never to one person, and an Off above always wins. */
    unit?: boolean;
    /** While nobody has set anything, people still do this on what they created themselves. */
    ownByDefault?: boolean;
}
export const SWITCH_ACTIONS: SwitchAction[] = [
    { key: 'PROJECT_CREATE', label: 'Create projects', help: 'Start a new project', group: 'Projects', page: 'projects', defaultOn: true },
    { key: 'PROJECT_UPDATE', label: 'Edit projects', help: 'Change details, people and settings of projects they work on', group: 'Projects', page: 'projects', defaultOn: true },
    { key: 'PROJECT_DELETE', label: 'Delete projects', help: 'On: any project they can open. If not set, only projects they created', group: 'Projects', page: 'projects', defaultOn: false, ownByDefault: true },
    { key: 'TASK_CREATE', label: 'Create tasks', help: 'Add tasks to projects they work on', group: 'Tasks', page: 'tasks', defaultOn: true },
    { key: 'TASK_UPDATE', label: 'Edit tasks', help: 'Change details and dates. People can always update progress on their own tasks', group: 'Tasks', page: 'tasks', defaultOn: true },
    { key: 'TASK_ASSIGN', label: 'Assign tasks', help: 'Give a task to someone else', group: 'Tasks', page: 'tasks', defaultOn: true },
    { key: 'TASK_DELETE', label: 'Delete tasks', help: 'On: any task in projects they can open. If not set, only tasks they created', group: 'Tasks', page: 'tasks', defaultOn: false, ownByDefault: true },
    { key: 'QUICK_MEETING_CREATE', label: 'Create quick meetings', help: 'Start or request a quick meeting', group: 'Meetings', page: 'meetings', defaultOn: true },
    { key: 'MEETING_CREATE', label: 'Schedule meetings and events', help: 'Add meetings and events to the calendar', group: 'Meetings', page: 'calendar', defaultOn: true },
    { key: 'MEETING_UPDATE', label: 'Edit and reschedule meetings', help: 'Change meetings and events they are allowed to manage', group: 'Meetings', page: 'calendar', defaultOn: true },
    { key: 'MEETING_DELETE', label: 'Cancel meetings', help: 'Cancel or delete meetings and events they are allowed to manage', group: 'Meetings', page: 'calendar', defaultOn: true },
    { key: 'REPORT_EXPORT', label: 'Export monitoring reports', help: 'Download reports from Detailed Monitoring', group: 'Monitoring', page: 'detailed-monitoring', defaultOn: true },
    ...REPORT_SWITCHES.map((r): SwitchAction => ({
        key: r.key, label: r.label, group: r.action === 'VIEW' ? 'View reports' : 'Download reports', page: 'reports', defaultOn: false,
        help: `${r.action === 'VIEW' ? 'Open the report on screen' : 'Save the report as an Excel file'}. If not set, only managers who have it in Manager permissions`,
    })),
    ...UNIT_SWITCHES.map((u): SwitchAction => ({ key: u.key, label: u.label, help: u.help, group: 'Department and team leaders', page: u.page, defaultOn: false })),
    { key: 'ORG_TRANSFER_WITHIN_DEPARTMENT', label: 'Move people inside the department', help: 'Transfer members between places in the same department', group: 'Transfers and requests', defaultOn: false, unit: true },
    { key: 'ORG_TRANSFER_BETWEEN_TEAMS', label: 'Move people between teams', help: 'Transfer members from one team to another', group: 'Transfers and requests', defaultOn: false, unit: true },
    { key: 'ORG_MANAGE_OPERATORS', label: 'Manage team operators', help: 'Move or swap team operators', group: 'Transfers and requests', defaultOn: false, unit: true },
    { key: 'ORG_APPROVE_REQUESTS', label: 'Approve requests', help: 'Decide requests when a workflow names them as approver', group: 'Transfers and requests', defaultOn: false, unit: true },
    { key: 'ORG_REQUEST_CROSS_DEPARTMENT_TRANSFER', label: 'Request transfers', help: 'Ask to move someone. It still needs approval', group: 'Transfers and requests', defaultOn: false, unit: true },
    { key: 'ORG_REQUEST_TEAM_LEAD_REPLACEMENT', label: 'Request a new team lead', help: 'Ask to change a team lead. It still needs approval', group: 'Transfers and requests', defaultOn: false, unit: true },
    { key: 'ORG_REQUEST_MEMBERSHIP_CHANGE', label: 'Request department changes', help: 'Ask to add or remove department members. It still needs approval', group: 'Transfers and requests', defaultOn: false, unit: true },
];
const ACTION = new Map(SWITCH_ACTIONS.map((a) => [a.key, a]));
/** Checked on every request before the switches existed; the others only where their rule is enforced. */
const ALWAYS_CHECKED = new Set(['PROJECT_CREATE', 'PROJECT_UPDATE', ...SWITCH_ACTIONS.filter((a) => a.unit).map((a) => a.key)]);
/** On for a transfer or approval capability reaches the chosen unit only; other actions carry no scope. */
const scopeOf = (target: TargetInfo, key: string, state: string): PolicyRule['scope'] =>
    (state === 'ALLOW' && ACTION.get(key)?.unit ? (target.teamId ? 'TEAM' : 'DEPARTMENT_AND_DESCENDANTS') : null);

const STATE_OF: Record<SwitchValue, 'ALLOW' | 'DENY' | 'INHERIT'> = { ON: 'ALLOW', OFF: 'DENY', DEFAULT: 'INHERIT' };
const valueOf = (state: string | null | undefined): SwitchValue => (state === 'ALLOW' ? 'ON' : state === 'DENY' ? 'OFF' : 'DEFAULT');

interface Person {
    userId: string;
    companyMemberId: string;
    isClient: boolean;
    paths: OrgPath[];
    granted: Set<string>;
    revoked: Set<string>;
    pages: Map<string, string>;
    /** Actions a manager has through their manager permissions while no switch is set (reports). */
    byRole?: Set<string>;
}
interface Company {
    set: PolicySet;
    groups: IGroupModuleOverride[];
    pageDefaults: Record<string, boolean>;
    people: Person[];
}

const mapOf = (value: any): Map<string, string> => new Map(value instanceof Map ? value : Object.entries(value || {}));
const groupKey = (target: TargetInfo) => target.key;

export class AccessSwitchService {
    // ── What is true now ─────────────────────────────────────────────────────────────

    private static async company(companyId: string): Promise<Company> {
        const [set, facts, record] = await Promise.all([
            OrgPermissionEngine.policySet(companyId),
            OrgPermissionPolicyService.companyFacts(companyId),
            ModuleAccessService.getOrCreateCompanyModuleAccess(companyId),
        ]);
        const [states, managers] = await Promise.all([
            MembershipPermissionService.statesFor(companyId, facts.people.map((p) => p.userId)),
            this.managerReports(companyId),
        ]);
        const pages = new Map(record.employeeOverrides.map((o) => [String(o.employeeId), mapOf(o.overrides)]));
        return {
            set,
            groups: record.groupOverrides ?? [],
            pageDefaults: record.globalSettings as Record<string, boolean>,
            people: facts.people.map((p) => ({
                userId: p.userId, companyMemberId: p.companyMemberId, isClient: p.isClient, paths: p.paths,
                granted: new Set(states.get(p.userId)?.granted ?? []),
                revoked: new Set(states.get(p.userId)?.revoked ?? []),
                pages: pages.get(p.userId) ?? pages.get(p.companyMemberId) ?? new Map(),
                byRole: managers.get(p.userId),
            })),
        };
    }

    /** The reports each manager has through their manager permissions (as ReportAccessService decides them). */
    private static async managerReports(companyId: string, userId?: string): Promise<Map<string, Set<string>>> {
        const company = new Types.ObjectId(companyId);
        const managers = await CompanyMember.find({ companyId: company, status: 'ACTIVE', memberType: MANAGER_MEMBER_TYPE, ...(userId ? { userId: new Types.ObjectId(userId) } : {}) }).distinct('userId');
        const records: any[] = managers.length ? await ManagerPermission.find({ companyId: company, managerId: { $in: managers } }).lean() : [];
        const byManager = new Map(records.map((r) => [String(r.managerId), r]));
        return new Map(managers.map((id) => {
            const record = byManager.get(String(id));
            const held = new Set<string>(record?.isSuspended ? [] : (record?.permissions ?? this.managerDefaults()).filter((p: string) => !record?.restrictions?.includes(p)));
            return [String(id), new Set(REPORT_SWITCHES.filter((r) => managerMay(held, r.type, r.action)).map((r) => r.key))];
        }));
    }

    /** Whether a person can do an action, with these policies (as the endpoints decide it). */
    private static canDo(set: PolicySet, person: Person, key: string): boolean {
        const normal = ACTION.get(key)!.defaultOn || Boolean(person.byRole?.has(key));
        const rule = ORG_INTEGRATIONS[key]?.resourceRule;
        const checked = set.closest || ALWAYS_CHECKED.has(key) || (rule !== undefined && getRuleMode(rule) === 'enforce');
        if (!checked) return normal;
        const decision = resolveOrg(set, person.paths, key, widestScope(key), resolveOptionsFor(key));
        if (ACTION.get(key)!.unit) return !person.isClient && decision.state === 'ALLOW';
        const revoked = person.revoked.has(key);
        const granted = person.granted.has(key);
        return finalHold({
            org: holdGeneral(decision), legacy: !revoked && (granted || normal), revoked, isClient: person.isClient,
            individual: Boolean(decision.closest) && granted,
        });
    }

    private static canOpen(company: Company, closest: boolean, groups: PolicySet, person: Person, key: string): boolean {
        const own = resolveOverrideState(person.pages.get(key));
        if (own !== 'INHERIT') return own === 'ALLOW';
        const group = closest ? groupModuleState(groups, person.paths, key).state : 'NONE';
        return group === 'NONE' ? Boolean(company.pageDefaults[key]) : group === 'ALLOW';
    }

    private static hasOwn(person: Person, kind: SwitchKind, key: string): boolean {
        return kind === 'ACTION'
            ? person.granted.has(key) || person.revoked.has(key)
            : resolveOverrideState(person.pages.get(key)) !== 'INHERIT';
    }

    /** The published policies with one rule of one group changed. */
    private static withRule(set: PolicySet, target: Pick<TargetInfo, 'key' | 'ref'>, rule: PolicyRule): PolicySet {
        const byKey = new Map(set.byKey);
        const current = byKey.get(target.key);
        const rules = new Map(current?.rules ?? []);
        if (rule.state === 'INHERIT') rules.delete(rule.permission);
        else rules.set(rule.permission, rule);
        byKey.set(target.key, { id: 'preview', key: target.key, ref: target.ref, revision: current?.revision ?? 0, rules });
        return { ...set, byKey };
    }

    private static withPage(groups: IGroupModuleOverride[], targetKey: string, key: string, state: 'ALLOW' | 'DENY' | 'INHERIT'): IGroupModuleOverride[] {
        const own = mapOf(groups.find((g) => g.targetKey === targetKey)?.overrides);
        if (state === 'INHERIT') own.delete(key);
        else own.set(key, state);
        return [...groups.filter((g) => g.targetKey !== targetKey), { targetKey, overrides: own as any }];
    }

    // ── The screen ───────────────────────────────────────────────────────────────────

    static async view(companyId: string, input: SwitchTarget) {
        const [set, enforced, modules] = await Promise.all([
            OrgPermissionEngine.policySet(companyId),
            Promise.resolve(OrgPermissionEngine.mode(companyId) === 'enforce'),
            ModuleAccessService.getGlobalModuleAccess(companyId),
        ]);
        const base = { on: Boolean(set.closest), enforced, companyRevision: set.companyRevision };
        const pages = modules.modules.filter((m) => m.key !== 'manager').map((m) => ({
            key: m.key, label: m.name, help: m.description, defaultOn: m.isGloballyEnabled,
            blocked: !m.isPermittedByPlan ? 'Not included in your plan' : !m.isPermittedByCompany ? 'Turned off for the whole company in Feature Controls' : null,
        }));
        return input.targetType === 'MEMBER'
            ? { ...base, ...(await this.memberView(companyId, input.targetId, set, pages)) }
            : { ...base, ...(await this.groupView(companyId, input, pages)) };
    }

    private static async groupView(companyId: string, input: SwitchTarget, pages: Array<{ key: string; label: string; help: string; defaultOn: boolean; blocked: string | null }>) {
        const target = await OrgPermissionPolicyService.resolveTarget(companyId, input as any);
        const company = await this.company(companyId);
        // Shown as it works once started, so the switches mean the same before and after.
        const closest: PolicySet = { ...company.set, closest: true };
        const groups = groupModuleSet(companyId, company.groups);
        const reached = company.people.filter((p) => OrgPermissionPolicyService.reaches(target, p.paths));
        const row = (kind: SwitchKind, set: PolicySet, item: { key: string; label: string; help: string; defaultOn: boolean; blocked?: string | null }) => {
            const own = valueOf(set.byKey.get(target.key)?.rules.get(item.key)?.state);
            const unit = kind === 'ACTION' && Boolean(ACTION.get(item.key)?.unit);
            const inherited = resolveLayers(parentLayersOf(set, target.path, target.key, !unit), item.key, 'COMPANY', !unit);
            // Transfers and approvals keep the older rule: an Off above cannot be opened below.
            const locked = unit && inherited.state === 'DENY';
            const allowed = locked ? false : own !== 'DEFAULT' ? own === 'ON' : inherited.state === 'NONE' ? item.defaultOn : inherited.state === 'ALLOW';
            // People whose own, team or other group setting gives them something else.
            const exceptions = reached.filter((p) => (kind === 'ACTION'
                ? this.canDo(closest, p, item.key)
                : this.canOpen(company, true, groups, p, item.key)) !== allowed).length;
            return { key: item.key, label: item.label, help: item.help, value: own, allowed, from: inherited.origin?.targetKey ?? null, inherits: inherited.state === 'NONE' ? item.defaultOn : inherited.state === 'ALLOW', ownByDefault: kind === 'ACTION' && Boolean(ACTION.get(item.key)?.ownByDefault) && inherited.state === 'NONE', exceptions, blocked: item.blocked ?? null, locked: locked ? 'Turned off above. Turn it on there first' : null as string | null };
        };
        const actionRows = SWITCH_ACTIONS.map((a) => ({ ...row('ACTION', closest, a), page: a.page, group: a.group }));
        const pageRows = pages.map((p) => row('PAGE', groups, p));
        const labels = await OrgPermissionPolicyService.keyLabels(companyId, [...new Set([...actionRows, ...pageRows].map((r) => r.from).filter(Boolean) as string[])]);
        const named = <T extends { value: SwitchValue; from: string | null; locked: string | null }>(r: T) => ({
            ...r, from: undefined,
            source: r.value !== 'DEFAULT' && !r.locked ? 'Set here' : r.from ? `From ${labels[r.from] ?? 'a wider level'}` : 'Company default',
        });
        return {
            target: { targetType: input.targetType, targetId: input.targetId, label: target.label, people: reached.length },
            editable: true, note: null as string | null,
            actions: actionRows.map(named), pages: pageRows.map(named),
        };
    }

    private static async memberView(companyId: string, userId: string, set: PolicySet, pages: Array<{ key: string; label: string; help: string; defaultOn: boolean; blocked: string | null }>) {
        const [account, actor, states, record, paths] = await Promise.all([
            Types.ObjectId.isValid(userId) ? User.findById(userId, 'name avatar', { lean: true }) as any : null,
            CompanyActorService.resolveById(userId, companyId),
            MembershipPermissionService.statesFor(companyId, [userId]),
            ModuleAccessService.getOrCreateCompanyModuleAccess(companyId),
            OrgPermissionEngine.paths(companyId, userId),
        ]);
        const isAdmin = Boolean(actor?.hasAccess && isAdminRoleName(actor.role));
        // The company's own admin account may have no membership record: shown as an admin.
        const state = states.get(userId) ?? (isAdmin ? { granted: [], revoked: [], membershipId: '', editable: 'EDITABLE' as const } : null);
        if (!account || !state || !actor) throw fail(404, 'Member not found', 'MEMBER_NOT_FOUND');
        const person: Person = {
            userId, companyMemberId: state.membershipId, paths, isClient: actor.memberType === 'CLIENT', granted: new Set(state.granted), revoked: new Set(state.revoked),
            byRole: (await this.managerReports(companyId, userId)).get(userId),
            pages: mapOf(record.employeeOverrides.find((o) => String(o.employeeId) === userId || String(o.employeeId) === state.membershipId)?.overrides),
        };
        const closest: PolicySet = { ...set, closest: true };
        const groups = groupModuleSet(companyId, record.groupOverrides ?? []);
        const rows = [
            ...SWITCH_ACTIONS.map((a) => {
                const decision = resolveOrg(closest, paths, a.key, widestScope(a.key), resolveOptionsFor(a.key));
                const value: SwitchValue = person.revoked.has(a.key) ? 'OFF' : person.granted.has(a.key) ? 'ON' : 'DEFAULT';
                const from = decision.state === 'NONE' || (person.isClient && decision.state === 'ALLOW') ? null : decision.trail.find((r) => r.origin)?.origin?.targetKey ?? null;
                const inherits = this.canDo(closest, { ...person, granted: new Set(), revoked: new Set() }, a.key);
                return { kind: 'ACTION' as const, key: a.key, label: a.label, help: a.help, page: a.page, group: a.group, value, from, inherits, ownByDefault: Boolean(a.ownByDefault) && !isAdmin && decision.state === 'NONE', allowed: isAdmin || (value === 'DEFAULT' ? inherits : value === 'ON'), blocked: null as string | null, locked: a.unit && !isAdmin ? 'Set this for their department or team' : null };
            }),
            ...pages.map((p) => {
                const own = valueOf(resolveOverrideState(person.pages.get(p.key)));
                const group = groupModuleState(groups, paths, p.key);
                const inherits = group.state === 'NONE' ? p.defaultOn : group.state === 'ALLOW';
                return { kind: 'PAGE' as const, key: p.key, label: p.label, help: p.help, page: undefined, group: undefined, value: own, from: group.from, inherits, ownByDefault: false, allowed: isAdmin || (own === 'DEFAULT' ? inherits : own === 'ON'), blocked: p.blocked, locked: null as string | null };
            }),
        ];
        const labels = await OrgPermissionPolicyService.keyLabels(companyId, [...new Set(rows.map((r) => r.from).filter(Boolean) as string[])]);
        const named = rows.map(({ from, ...r }) => ({
            ...r, exceptions: 0,
            source: isAdmin ? 'Company Admins always have access' : r.value !== 'DEFAULT' ? 'Set for this person' : from ? `From ${labels[from] ?? 'their team'}` : 'Company default',
        }));
        const note = isAdmin ? 'This person is a Company Admin. Company Admins always have access.'
            : !actor.hasAccess ? 'This person is not an active member.'
                : state.editable !== 'EDITABLE' ? 'Actions for this person are managed by their home organization. Pages can still be changed.' : null;
        return {
            target: { targetType: 'MEMBER' as const, targetId: userId, label: account.name ?? 'Member', people: 1 },
            editable: !isAdmin && actor.hasAccess, actionsEditable: state.editable === 'EDITABLE', note,
            actions: named.filter((r) => r.kind === 'ACTION'), pages: named.filter((r) => r.kind === 'PAGE'),
            manager: isAdmin || actor.memberType !== MANAGER_MEMBER_TYPE || !actor.hasAccess ? null : await this.managerView(companyId, userId),
        };
    }

    /** What a manager may do in Manager Workspace, and whether the workspace is open for them. */
    private static async managerView(companyId: string, userId: string) {
        const [record, workspace] = await Promise.all([
            ManagerPermission.findOne({ companyId: new Types.ObjectId(companyId), managerId: new Types.ObjectId(userId) }).lean() as any,
            evaluateManagerWorkspace({ companyId, userId, role: 'EMPLOYEE' }, { includeFeatureToggle: true, log: false }),
        ]);
        const held = new Set<string>(record?.permissions ?? this.managerDefaults());
        return {
            workspaceOpen: workspace.allowed,
            rows: this.managerKeys().map((p) => ({
                key: p.key, label: p.label, help: p.description ?? '', group: p.module as string, value: (held.has(p.key) ? 'ON' : 'OFF') as SwitchValue,
                allowed: held.has(p.key), inherits: false, ownByDefault: false, exceptions: 0, blocked: null as string | null, locked: null as string | null, source: 'Set for this manager',
            })),
        };
    }

    /** Without a record a manager has the default set (as the manager screens show it). */
    private static managerDefaults(): string[] {
        return getRuleMode(MANAGER_IDENTITY_RULE) === 'enforce' ? MANAGER_BASELINE_PERMISSIONS : [...DEFAULT_MANAGER_PERMISSIONS];
    }

    /** Manager permissions some endpoint checks now. */
    private static managerKeys() {
        const inactive = new Set(inactiveManagerPermissions(ManagerPermissionGate.mode()));
        return permissionCatalogue().permissions.filter((p) => p.kind === 'MANAGER' && !inactive.has(p.key));
    }

    /** One manager permission of one manager, saved like the Manager permissions dialog does. */
    static async applyToManager(actor: PolicyActor, userId: string, change: SwitchChange): Promise<SwitchValue> {
        if (change.value === 'DEFAULT') throw fail(400, 'A manager permission is either On or Off.', 'UNKNOWN_SWITCH');
        const record: any = await ManagerPermission.findOne({ companyId: new Types.ObjectId(actor.companyId), managerId: new Types.ObjectId(userId) }).lean();
        const held = new Set<string>(record?.permissions ?? this.managerDefaults());
        const from: SwitchValue = held.has(change.key) ? 'ON' : 'OFF';
        if (from === change.value) return from;
        if (change.value === 'ON') held.add(change.key);
        else held.delete(change.key);
        await ManagerAssignmentService.updatePermissions(actor.companyId, userId, actor.userId, [...held], record?.restrictions ?? []);
        return from;
    }

    // ── One switch of a department or team ───────────────────────────────────────────

    private static check(change: SwitchChange) {
        if (change.kind === 'MANAGER') throw fail(400, 'Manager permissions are set for one person.', 'PERSON_ONLY');
        if (change.kind === 'ACTION' ? !ACTION.has(change.key) : change.key === 'manager') throw fail(400, 'This switch does not exist.', 'UNKNOWN_SWITCH');
    }

    private static async requireStarted(companyId: string) {
        if (!(await OrgPermissionEngine.switchesOn(companyId))) {
            throw fail(409, 'Turn on simple switches for your company first.', 'SWITCHES_NOT_STARTED');
        }
    }

    private static async names(userIds: string[]) {
        const users: any[] = userIds.length ? await User.find({ _id: { $in: userIds.map((id) => new Types.ObjectId(id)) } }, 'name', { lean: true }) : [];
        const byId = new Map(users.map((u) => [String(u._id), u.name]));
        return userIds.map((id) => byId.get(id) ?? 'Member');
    }

    /** Whether a group with its own setting lies inside the target (its positions included). */
    private static async insideKeys(companyId: string, target: TargetInfo, keys: string[]): Promise<string[]> {
        const parsed = keys.filter((k) => k !== target.key).map((key) => {
            const [kind, second, third] = key.split(':');
            return kind === 'POSITION' ? { key, kind: second, id: third } : { key, kind, id: second };
        }).filter((k) => k.kind === 'DEPARTMENT' || k.kind === 'TEAM');
        if (target.teamId) return parsed.filter((k) => k.kind === 'TEAM' && k.id === target.teamId).map((k) => k.key);
        const tree = await OrgPermissionEngine.departments(companyId);
        const teamIds = [...new Set(parsed.filter((k) => k.kind === 'TEAM').map((k) => k.id))];
        const teams: any[] = teamIds.length
            ? await Team.find({ companyId: new Types.ObjectId(companyId), _id: { $in: teamIds.map((id) => new Types.ObjectId(id)) } }, 'organizationDepartmentId', { lean: true }) : [];
        const departmentOf = new Map(teams.map((t) => [String(t._id), t.organizationDepartmentId ? String(t.organizationDepartmentId) : null]));
        return parsed.filter((k) => {
            const id = k.kind === 'TEAM' ? departmentOf.get(k.id) : k.id;
            return Boolean(id && OrgPermissionEngine.chainOf(id, tree, false)?.includes(target.departmentId!));
        }).map((k) => k.key);
    }

    /**
     * What changes inside the target with it. On or Off reaches everyone inside: the teams' and
     * people's own setting for this switch is removed, so they follow. A team or person can then be
     * switched separately again. "Use default" leaves them; an undo puts them back.
     */
    private static async inside(companyId: string, company: Company, target: TargetInfo, change: SwitchChange): Promise<InsideChange> {
        const set = change.kind === 'ACTION' ? company.set : groupModuleSet(companyId, company.groups);
        const reached = company.people.filter((p) => OrgPermissionPolicyService.reaches(target, p.paths));
        const out: InsideChange = { groups: [], people: [], replaced: [] };
        if (change.restore) {
            const known = change.kind === 'ACTION' ? [...set.byKey.keys()] : change.restore.flatMap((r) => (r.targetKey ? [r.targetKey] : []));
            const allowed = new Set(await this.insideKeys(companyId, target, known));
            for (const r of change.restore) {
                if (r.targetKey && allowed.has(r.targetKey)) out.groups.push({ targetKey: r.targetKey, rule: { permission: change.key, state: STATE_OF[r.value] as 'ALLOW' | 'DENY', scope: (r.scope ?? null) as PolicyRule['scope'] } });
                const person = r.userId ? reached.find((p) => p.userId === r.userId) : undefined;
                if (person) out.people.push({ person, value: r.value });
            }
            return out;
        }
        if (change.value === 'DEFAULT') return out;
        const own = [...set.byKey.entries()].filter(([, policy]) => ['ALLOW', 'DENY'].includes(policy.rules.get(change.key)?.state ?? ''));
        for (const key of await this.insideKeys(companyId, target, own.map(([k]) => k))) {
            const rule = set.byKey.get(key)!.rules.get(change.key)!;
            out.groups.push({ targetKey: key, rule: { permission: change.key, state: 'INHERIT', scope: null } });
            out.replaced.push({ targetKey: key, value: valueOf(rule.state) as 'ON' | 'OFF', scope: rule.scope });
        }
        for (const person of reached) {
            if (!this.hasOwn(person, change.kind, change.key)) continue;
            const value = change.kind === 'ACTION' ? (person.revoked.has(change.key) ? 'OFF' : 'ON') : valueOf(resolveOverrideState(person.pages.get(change.key)));
            out.people.push({ person, value: 'DEFAULT' });
            out.replaced.push({ userId: person.userId, value: value as 'ON' | 'OFF' });
        }
        return out;
    }

    private static withOwn(person: Person, kind: SwitchKind, key: string, value: SwitchValue): Person {
        const next = { ...person, granted: new Set(person.granted), revoked: new Set(person.revoked), pages: new Map(person.pages) };
        if (kind === 'PAGE') { if (value === 'DEFAULT') next.pages.delete(key); else next.pages.set(key, STATE_OF[value]); return next; }
        next.granted.delete(key); next.revoked.delete(key);
        if (value !== 'DEFAULT') (value === 'ON' ? next.granted : next.revoked).add(key);
        return next;
    }

    private static async plan(companyId: string, input: SwitchTarget, change: SwitchChange) {
        this.check(change);
        await this.requireStarted(companyId);
        const target = await OrgPermissionPolicyService.resolveTarget(companyId, input as any);
        const company = await this.company(companyId);
        const inside = await this.inside(companyId, company, target, change);
        const state = STATE_OF[change.value];
        let nextSet = company.set;
        let nextOverrides = company.groups;
        if (change.kind === 'ACTION') {
            nextSet = this.withRule(nextSet, target, { permission: change.key, state, scope: scopeOf(target, change.key, state) });
            for (const g of inside.groups) nextSet = this.withRule(nextSet, { key: g.targetKey, ref: nextSet.byKey.get(g.targetKey)!.ref }, g.rule);
        } else {
            nextOverrides = this.withPage(nextOverrides, groupKey(target), change.key, state);
            for (const g of inside.groups) nextOverrides = this.withPage(nextOverrides, g.targetKey, change.key, g.rule.state);
        }
        const groups = groupModuleSet(companyId, company.groups);
        const nextGroups = groupModuleSet(companyId, nextOverrides);
        const personal = new Map(inside.people.map((p) => [p.person.userId, p.value]));
        const gains: string[] = [];
        const losses: string[] = [];
        let people = 0;
        for (const person of company.people) {
            if (!OrgPermissionPolicyService.reaches(target, person.paths)) continue;
            people++;
            const own = personal.get(person.userId);
            const next = own === undefined ? person : this.withOwn(person, change.kind, change.key, own);
            const [before, after] = change.kind === 'ACTION'
                ? [this.canDo(company.set, person, change.key), this.canDo(nextSet, next, change.key)]
                : [this.canOpen(company, true, groups, person, change.key), this.canOpen(company, true, nextGroups, next, change.key)];
            if (before !== after) (after ? gains : losses).push(person.userId);
        }
        return { target, company, inside, state, people, gains, losses };
    }

    /** Who one group switch changes something for, and whose own settings it replaces. Reads only. */
    static async preview(companyId: string, input: SwitchTarget, change: SwitchChange) {
        const { target, company, inside, people, gains, losses } = await this.plan(companyId, input, change);
        const keys = inside.replaced.flatMap((r) => (r.targetKey ? [r.targetKey] : []));
        const labels = await OrgPermissionPolicyService.keyLabels(companyId, keys);
        const ids = inside.replaced.flatMap((r) => (r.userId ? [r.userId] : []));
        return {
            target: { targetType: input.targetType, targetId: input.targetId, label: target.label },
            people, gains: gains.length, losses: losses.length,
            names: await this.names([...losses, ...gains].slice(0, 6)),
            replaces: { total: inside.replaced.length, names: [...keys.map((k) => labels[k] ?? 'A team'), ...await this.names(ids)].slice(0, 6) },
            companyRevision: company.set.companyRevision,
        };
    }

    /**
     * Applies one group switch now. Returns what it was before and what it replaced (undo, history).
     * `writePeople` saves the action switches of single people through the existing individual write.
     */
    static async applyToGroup(
        actor: PolicyActor, input: SwitchTarget, change: SwitchChange, companyRevision: number,
        writePeople: (userIds: string[], key: string, value: SwitchValue) => Promise<void>,
    ) {
        const { target, company, inside, state, gains, losses } = await this.plan(actor.companyId, input, change);
        const impact = { affectedEmployees: gains.length + losses.length, gains: gains.length, losses: losses.length };
        const done = { label: target.label, impact, replaced: inside.replaced };
        if (change.kind === 'ACTION') {
            // Checked before anything is written; publishChange checks it again in its transaction.
            if (company.set.companyRevision !== companyRevision) throw OrgPermissionPolicyService.staleError();
            for (const value of ['DEFAULT', 'ON', 'OFF'] as const) {
                const ids = inside.people.filter((p) => p.value === value).map((p) => p.person.userId);
                if (ids.length) await writePeople(ids, change.key, value);
            }
            const published = await OrgPermissionPolicyService.publishChange(actor, input as any, { permission: change.key, state, scope: scopeOf(target, change.key, state) }, {
                companyRevision, reason: `Switch: ${ACTION.get(change.key)!.label} ${change.value === 'DEFAULT' ? 'use default' : change.value.toLowerCase()}`, impact,
                inside: inside.groups.map((g) => ({ targetKey: g.targetKey, change: g.rule })),
            });
            return { ...done, from: valueOf(published.previous.find((r) => r.permission === change.key)?.state), companyRevision: published.companyRevision };
        }
        const from = valueOf(mapOf(company.groups.find((g) => g.targetKey === target.key)?.overrides).get(change.key));
        await ModuleAccessService.updateGroupModuleAccess(actor.companyId, target.key, change.key as ModuleKey, state, actor.userId, {
            groups: inside.groups.map((g) => ({ targetKey: g.targetKey, state: g.rule.state })),
            people: inside.people.map((p) => ({ ids: [p.person.userId, p.person.companyMemberId], state: STATE_OF[p.value] })),
        });
        return { ...done, from, companyRevision: company.set.companyRevision };
    }

    static switchLabel(change: Pick<SwitchChange, 'kind' | 'key'>, pages: Array<{ key: string; name: string }>): string {
        if (change.kind === 'MANAGER') return `Manager: ${permissionCatalogue().permissions.find((p) => p.key === change.key)?.label ?? change.key}`;
        return change.kind === 'ACTION' ? ACTION.get(change.key)?.label ?? change.key : `${pages.find((p) => p.key === change.key)?.name ?? change.key} page`;
    }

    // ── Starting and stopping for the company ────────────────────────────────────────

    /** Who would gain or lose something when the company starts (or stops) using the switches. Reads only. */
    static async previewMode(companyId: string, precedence: OrgPrecedence) {
        const company = await this.company(companyId);
        const after = precedence === 'CLOSEST';
        const next: PolicySet = { ...company.set, closest: after };
        const groups = groupModuleSet(companyId, company.groups);
        const changes = new Map<string, { label: string; gains: string[]; losses: string[] }>();
        const affected = new Set<string>();
        const note = (key: string, label: string, person: Person, before: boolean, now: boolean) => {
            if (before === now) return;
            const entry = changes.get(key) ?? { label, gains: [], losses: [] };
            (now ? entry.gains : entry.losses).push(person.userId);
            changes.set(key, entry);
            affected.add(person.userId);
        };
        const pageKeys = [...new Set([...groups.byKey.values()].flatMap((g) => [...g.rules.keys()]))];
        const catalog = ModuleAccessService.getModuleCatalog().modules;
        for (const person of company.people) {
            for (const a of SWITCH_ACTIONS) note(a.key, a.label, person, this.canDo(company.set, person, a.key), this.canDo(next, person, a.key));
            for (const key of pageKeys) {
                note(`PAGE:${key}`, this.switchLabel({ kind: 'PAGE', key }, catalog), person,
                    this.canOpen(company, Boolean(company.set.closest), groups, person, key), this.canOpen(company, after, groups, person, key));
            }
        }
        const items = await Promise.all([...changes.values()].map(async (c) => ({
            label: c.label, gains: c.gains.length, losses: c.losses.length,
            gainNames: await this.names(c.gains.slice(0, 5)), lossNames: await this.names(c.losses.slice(0, 5)),
        })));
        return {
            on: Boolean(company.set.closest), enforced: OrgPermissionEngine.mode(companyId) === 'enforce',
            people: company.people.length, affected: affected.size, items, companyRevision: company.set.companyRevision,
        };
    }

    static async setMode(actor: PolicyActor, precedence: OrgPrecedence, companyRevision: number) {
        if (OrgPermissionEngine.mode(actor.companyId) !== 'enforce') {
            throw fail(409, 'Department and team permissions are not active for your company yet.', 'NOT_ENFORCED');
        }
        const preview = await this.previewMode(actor.companyId, precedence);
        const revision = await OrgPermissionPolicyService.setPrecedence(actor, precedence, companyRevision);
        await ModuleAccessService.invalidateMemberAccessCache(actor.companyId);
        return { companyRevision: revision, affected: preview.affected, items: preview.items.map(({ label, gains, losses }) => ({ label, gains, losses })) };
    }

    // ── History ──────────────────────────────────────────────────────────────────────

    static async history(companyId: string, limit = 30) {
        const rows: any[] = await AuditLog.find(
            { companyId: new Types.ObjectId(companyId), action: { $in: [AuditAction.ACCESS_SWITCH_CHANGED, AuditAction.ACCESS_SWITCHES_MODE_CHANGED] } },
            'action actorId description metadata createdAt', { lean: true },
        ).sort({ createdAt: -1 }).limit(limit);
        const actors: any[] = await User.find({ _id: { $in: rows.map((r) => r.actorId).filter(Boolean) } }, 'name', { lean: true });
        const byId = new Map(actors.map((u) => [String(u._id), u.name]));
        return rows.map((r) => ({
            id: String(r._id), at: new Date(r.createdAt).toISOString(), by: byId.get(String(r.actorId)) ?? 'An admin', text: r.description,
            change: r.action === AuditAction.ACCESS_SWITCH_CHANGED
                ? { targetType: r.metadata?.targetType, targetId: r.metadata?.targetId, kind: r.metadata?.kind, key: r.metadata?.key, from: r.metadata?.from, to: r.metadata?.to, replaced: r.metadata?.replaced ?? [] } : null,
        }));
    }
}
