/**
 * Who may do what with a task (rule: task-write).
 *
 * Not another permission system. It reuses what project-write reads (ProjectAccessService:
 * company role, effective permissions, relationships to the project, a manager's scope),
 * adds the task's own creator and assignee, and applies docs/ACCESS_CONTROL_BASELINE.md:
 * clients are read-only by default, editing needs an authorized relationship, deleting
 * needs explicit authorization. Seeing a task never lets anyone change it.
 *
 *   VIEW        open the task, its comments, bugs, attachments, recurrence and history
 *   CONTRIBUTE  comment, reply, react, report a bug, attach a file
 *   WORK        move it through stages and statuses, progress, checklist, time tracking
 *   EDIT        title, description, priority, dates, sprint/release, recurrence, cancel,
 *               reopen, archive, and other people's bugs and attachments
 *   ASSIGN      give it to someone else
 *   DELETE      soft delete
 *   CREATE      a new task in the project
 *   STRUCTURE   the project's task stages and modules
 *
 * A task assignment alone never opens a project: everything needs access to the project,
 * so a confidential project stays closed to an assignee who was removed from it.
 */
import { Types } from 'mongoose';
import { logger } from '../../config/logger';
import { AppError } from '../../utils/AppError';
import { Project } from '../companyadmin/projects/project.model';
import { ProjectService } from '../companyadmin/projects/project.service';
import { Task } from '../tasks/task.model';
import { UserService } from '../users/user.service';
import { isCompanyAdminRole } from '../deletion-log/deletion-log.service';
import { SessionUser } from './admin-access.service';
import { ProjectAccessService, ProjectActor, ProjectRelations } from './project-access.service';
import { applyRule, getRuleMode, noteRuleDifference, RuleMode } from './access-rules';
import { holdsFor } from './org-resource-holds';
import { switchedOff, switchesOn, switchOf } from './access-switches';
import { ORG_PERMISSIONS_RULE } from '../organization/permissions/org-permission-catalogue';
import { OrgPermissionEngine } from '../organization/permissions/org-permission-engine';

const RULE = 'task-write' as const;

export type TaskAction = 'VIEW' | 'CONTRIBUTE' | 'WORK' | 'EDIT' | 'ASSIGN' | 'DELETE' | 'CREATE' | 'STRUCTURE'
    /** Change or remove one's own bug or attachment (else EDIT). */
    | 'REMOVE_OWN';

/** Permissions from the existing catalogue. */
export const TASK_PERMISSIONS = {
    CREATE: 'TASK_CREATE',
    UPDATE: 'TASK_UPDATE',
    DELETE: 'TASK_DELETE',
    ASSIGN: 'TASK_ASSIGN',
} as const;

/** What a task response tells clients. */
export interface TaskCapabilities {
    canEdit: boolean;
    canUpdateStatus: boolean;
    canAssign: boolean;
    canDelete: boolean;
    canComment: boolean;
}

export interface TaskProjectRef {
    _id: unknown;
    createdById?: unknown;
    companyId?: unknown;
}

export interface TaskRef {
    _id?: unknown;
    projectId?: unknown;
    companyId?: unknown;
    createdBy?: unknown;
    assignedToId?: unknown;
}

/** What one check is about. `authorId`: who added the bug or attachment (REMOVE_OWN). */
export interface TaskTarget {
    project: TaskProjectRef;
    task?: TaskRef | null;
    authorId?: unknown;
}

const idOf = (value: unknown): string | null => {
    if (!value) return null;
    if (typeof value === 'object' && (value as any)._id) return String((value as any)._id);
    return String(value);
};

/** Fields an assignee may change on their own task (WORK); every other field is EDIT. */
const WORK_FIELDS = new Set(['stageId', 'statusId', 'progress', 'checklist', 'notes', 'actualHours', 'completedDate']);
const ASSIGN_FIELDS = new Set(['assignedToId', 'assignedToIds']);

/** The permission whose On / Off switch covers each action (working on one's own task has none). */
const SWITCH_OF_ACTION: Partial<Record<TaskAction, string>> = {
    CREATE: TASK_PERMISSIONS.CREATE, EDIT: TASK_PERMISSIONS.UPDATE, ASSIGN: TASK_PERMISSIONS.ASSIGN, DELETE: TASK_PERMISSIONS.DELETE,
};

export class TaskAccessService {
    static mode(): RuleMode {
        return getRuleMode(RULE);
    }

    /**
     * The decision itself, from what was loaded; no query.
     * @param useOrg apply organization policies (ORG 5; default: rule organization-permissions
     *        enforced for the actor's company). Relationship rights that never needed a
     *        permission (creators, people in charge, assignees on their own work) are unchanged.
     */
    static decide(actor: ProjectActor, relations: ProjectRelations, target: TaskTarget, action: TaskAction, useOrg = actor.org?.mode === 'enforce'): boolean {
        if (!this.sameCompany(actor.companyId, target)) return false;
        if (actor.isAdmin) return true;
        if (!actor.hasAccess) return false;

        const projectId = String(target.project._id);
        const userId = actor.userId;
        const isProjectCreator = idOf(target.project.createdById) === userId;
        const hold = holdsFor(actor, relations.orgContexts, projectId, useOrg);
        const holds = (permission: string) => hold(permission).held;
        // ORG 5: an organization grant whose scope covers the project stands in for taking part.
        const covered = (permission: string) => hold(permission).covers;

        const direct = isProjectCreator || relations.inCharge.has(projectId) || relations.member.has(projectId) || relations.client.has(projectId);
        const confidential = relations.confidential.has(projectId);
        // The same as ProjectService.canAccessProject, from relationships already loaded.
        const sees = direct || (!confidential && (relations.visibleToAll.has(projectId) || relations.teamLinked.has(projectId)));
        if (!sees) return false;

        // Responsible for the project's tasks.
        const leads = (isProjectCreator && !actor.isClient) || relations.inCharge.has(projectId) || relations.managerScope.has(projectId);
        // Takes part without being responsible. A team link never counts on a confidential project.
        const takesPart = relations.member.has(projectId) || relations.client.has(projectId)
            || (relations.teamLinked.has(projectId) && !confidential);
        const task = target.task;
        const isTaskCreator = !!task && idOf(task.createdBy) === userId && !actor.isClient;
        const isAssignee = !!task && idOf(task.assignedToId) === userId;

        const edits = leads || isTaskCreator || (holds(TASK_PERMISSIONS.UPDATE) && (takesPart || covered(TASK_PERMISSIONS.UPDATE)));
        const contributes = !actor.isClient || isAssignee || holds(TASK_PERMISSIONS.UPDATE);
        switch (action) {
            case 'VIEW':
                return true;
            case 'CONTRIBUTE':
                return contributes;
            case 'WORK':
                return isAssignee || edits;
            case 'EDIT':
                return edits;
            case 'REMOVE_OWN':
                return (contributes && !!target.authorId && idOf(target.authorId) === userId) || edits;
            case 'ASSIGN':
                return leads || isTaskCreator || (holds(TASK_PERMISSIONS.ASSIGN) && (takesPart || covered(TASK_PERMISSIONS.ASSIGN)));
            case 'DELETE':
                return isTaskCreator || (holds(TASK_PERMISSIONS.DELETE) && (leads || takesPart || covered(TASK_PERMISSIONS.DELETE)));
            case 'CREATE': {
                // Employees create tasks without the permission, unless it was turned off for them
                // or an organization policy refuses it for this project (ORG 5); clients only with it.
                if (!actor.isClient) {
                    if (!useOrg) return true;
                    const create = hold(TASK_PERMISSIONS.CREATE);
                    return !actor.revoked?.has(TASK_PERMISSIONS.CREATE) && (create.org !== 'NOT_HELD' || create.held);
                }
                return holds(TASK_PERMISSIONS.CREATE);
            }
            case 'STRUCTURE':
                return leads;
        }
    }

    static capabilities(actor: ProjectActor, relations: ProjectRelations, target: TaskTarget): TaskCapabilities {
        return {
            canEdit: this.decide(actor, relations, target, 'EDIT'),
            canUpdateStatus: this.decide(actor, relations, target, 'WORK'),
            canAssign: this.decide(actor, relations, target, 'ASSIGN'),
            canDelete: this.decide(actor, relations, target, 'DELETE'),
            canComment: this.decide(actor, relations, target, 'CONTRIBUTE'),
        };
    }

    /**
     * Creating tasks was turned off for this person: individually, or by a company, department,
     * team or position policy that applies to this project. Applied whatever the mode of task-write
     * and with or without the On / Off switches, wherever organization permissions are enforced:
     * an administrator's Off must never be saved without effect.
     */
    static async createTurnedOff(user: SessionUser, project: TaskProjectRef): Promise<boolean> {
        if (OrgPermissionEngine.mode(user.companyId) !== 'enforce') return false;
        const actor = await ProjectAccessService.actor(await this.withRole(user));
        if (actor.isAdmin || !actor.hasAccess) return false;
        if (await switchesOn(user.companyId)) return switchOf(actor, TASK_PERMISSIONS.CREATE) === 'OFF';
        if (actor.revoked?.has(TASK_PERMISSIONS.CREATE)) return true;
        if ((actor.org?.decisions.get(TASK_PERMISSIONS.CREATE)?.state ?? 'NONE') === 'NONE') return false;
        const relations = await ProjectAccessService.relationsFor(actor, [project._id]);
        return holdsFor(actor, relations.orgContexts, String(project._id), true)(TASK_PERMISSIONS.CREATE).org === 'NOT_HELD';
    }

    /** What task responses report today (off and shadow). */
    static todayCapabilities(user: { userId: string; role?: string }, task: TaskRef): TaskCapabilities {
        return {
            canEdit: true,
            canUpdateStatus: true,
            canAssign: true,
            canDelete: isCompanyAdminRole(user.role || '') || idOf(task.createdBy) === user.userId,
            canComment: true,
        };
    }

    /** The task action an update needs, from the fields it really changes. */
    static actionsForUpdate(task: Record<string, any>, data: Record<string, any>): TaskAction[] {
        const actions = new Set<TaskAction>();
        for (const [field, value] of Object.entries(data || {})) {
            if (value === undefined || this.unchanged(task[field], value)) continue;
            if (ASSIGN_FIELDS.has(field)) {
                const next = field === 'assignedToIds' ? (Array.isArray(value) ? value[0] : value) : value;
                if (!this.unchanged(task.assignedToId, next ?? null)) actions.add('ASSIGN');
            } else if (WORK_FIELDS.has(field)) actions.add('WORK');
            else actions.add('EDIT');
        }
        return [...actions];
    }

    /**
     * Applies the rule to one action.
     * @param target what the action is about, or a loader (run only when the rule is not off)
     * @param todayAllowed what the endpoint decides today
     * @param options.projectAccess today's ProjectService.canAccessProject answer, when already known (VIEW)
     */
    static async check(
        user: SessionUser,
        target: TaskTarget | (() => Promise<TaskTarget | null>),
        actions: TaskAction | TaskAction[],
        todayAllowed: boolean,
        message: string,
        options: { projectAccess?: boolean } = {}
    ): Promise<void> {
        const mode = this.mode();
        const list = Array.isArray(actions) ? actions : [actions];
        if (list.includes('CREATE')) {
            const loaded = typeof target === 'function' ? await target() : target;
            if (loaded && await this.createTurnedOff(user, loaded.project)) throw switchedOff();
        }
        // The company's On / Off switches apply whatever the rule's mode (access-switches.ts).
        if (list.some((action) => SWITCH_OF_ACTION[action]) && await switchesOn(user.companyId)) {
            const actor = await ProjectAccessService.actor(await this.withRole(user));
            const states = list.map((action) => (SWITCH_OF_ACTION[action] ? switchOf(actor, SWITCH_OF_ACTION[action]!) : 'DEFAULT'));
            if (states.includes('OFF')) throw switchedOff();
            if ((mode !== 'enforce' || list.every((action) => action === 'DELETE')) && !todayAllowed && states.every((state) => state === 'ON')) {
                const loaded = typeof target === 'function' ? await target() : target;
                if (loaded) {
                    const relations = await ProjectAccessService.relationsFor(actor, [loaded.project._id]);
                    if (list.every((action) => this.decide(actor, relations, loaded, action)
                        || (action === 'DELETE' && ProjectAccessService.opensForEveryone(actor, relations, loaded.project)))) return;
                }
            }
        }
        if (mode === 'off') {
            if (!todayAllowed) throw AppError.forbidden(message);
            return;
        }
        if (list.length === 0) {
            if (!todayAllowed) throw AppError.forbidden(message);
            return;
        }
        let resourceId: string | undefined;
        let action: TaskAction = list[0];
        const decideNow = async () => {
            const loaded = typeof target === 'function' ? await target() : target;
            // Nothing to decide (not found): the endpoint answers as it does today.
            if (!loaded) return todayAllowed;
            resourceId = idOf(loaded.task?._id) ?? idOf(loaded.project._id) ?? undefined;
            const actor = await ProjectAccessService.actor(await this.withRole(user));
            if (list.includes('VIEW')) {
                action = 'VIEW';
                if (!this.sameCompany(actor.companyId, loaded) || !actor.hasAccess) return false;
                const sees = options.projectAccess
                    ?? await ProjectService.canAccessProject(String(user.companyId), user.userId, String(loaded.project._id));
                if (!sees) return false;
            }
            const others = list.filter((a) => a !== 'VIEW');
            if (others.length === 0) return true;
            const relations = await ProjectAccessService.relationsFor(actor, [loaded.project._id]);
            this.noteOrgDifference(actor, relations, loaded, others);
            const refused = others.find((a) => !this.decide(actor, relations, loaded, a));
            action = refused ?? others[0];
            return !refused;
        };
        const allowed = await this.guarded(decideNow, todayAllowed);
        if (allowed === todayAllowed) {
            if (!todayAllowed) throw AppError.forbidden(message);
            return;
        }
        const context = { userId: user.userId, companyId: user.companyId, resourceType: 'TASK', resourceId };
        if (!allowed) {
            if (!applyRule(RULE, false, { ...context, reason: `TASK_${action}_NOT_AUTHORIZED` })) throw AppError.forbidden(message);
            return;
        }
        // Allowed now, refused today: deleting with TASK_DELETE someone else's task.
        noteRuleDifference(RULE, { ...context, reason: `TASK_${action}_AUTHORIZED` });
        if (mode !== 'enforce') throw AppError.forbidden(message);
    }

    /**
     * Capabilities for tasks of one project, as the response should report them.
     * Off and shadow: today's values. Enforce: the rule's decisions, in a fixed number of queries.
     */
    static async capabilitiesFor(
        user: SessionUser & { role?: string },
        project: TaskProjectRef,
        tasks: TaskRef[]
    ): Promise<TaskCapabilities[]> {
        if (tasks.length === 0) return [];
        const enforced = this.mode() === 'enforce';
        const switches = await switchesOn(user.companyId);
        if (!enforced && !switches) return tasks.map((task) => this.todayCapabilities(user, task));
        const actor = await ProjectAccessService.actor(await this.withRole(user));
        const state = (permission: string) => (switches ? switchOf(actor, permission) : 'DEFAULT');
        const [edit, assign, remove] = [state(TASK_PERMISSIONS.UPDATE), state(TASK_PERMISSIONS.ASSIGN), state(TASK_PERMISSIONS.DELETE)];
        const relations = enforced || remove === 'ON' ? await ProjectAccessService.relationsFor(actor, [project._id]) : null;
        return tasks.map((task) => {
            const base = enforced ? this.capabilities(actor, relations!, { project, task }) : this.todayCapabilities(user, task);
            return {
                ...base,
                canEdit: base.canEdit && edit !== 'OFF',
                canAssign: base.canAssign && assign !== 'OFF',
                canDelete: remove === 'OFF' ? false : base.canDelete || (remove === 'ON' && (this.decide(actor, relations!, { project, task }, 'DELETE') || ProjectAccessService.opensForEveryone(actor, relations!, project))),
            };
        });
    }

    /** Whether this person may create tasks in the project (for the "Create task" button). */
    static async mayCreate(user: SessionUser, project: TaskProjectRef, today: boolean): Promise<boolean> {
        if (today && await this.createTurnedOff(user, project)) return false;
        if (this.mode() !== 'enforce' || !today) return today;
        const actor = await ProjectAccessService.actor(await this.withRole(user));
        return this.decide(actor, await ProjectAccessService.relationsFor(actor, [project._id]), { project }, 'CREATE');
    }

    // ── Loaders for endpoints that only have an id ───────────────────────────

    /** The task and its project, by task id, whatever the company (a different company is refused). */
    static async loadTask(taskId: unknown): Promise<TaskTarget | null> {
        if (!Types.ObjectId.isValid(String(taskId))) return null;
        const task: any = await Task.findById(taskId).select('projectId companyId createdBy assignedToId').lean();
        if (!task) return null;
        const project: any = await Project.findById(task.projectId).select('createdById companyId').lean();
        return project ? { project, task } : null;
    }

    /** For a task already loaded: its project is read only when the rule is not off. */
    static forTask(task: TaskRef | null | undefined, authorId?: unknown): () => Promise<TaskTarget | null> {
        return async () => {
            if (!task?.projectId) return null;
            const project: any = await Project.findById(task.projectId).select('createdById companyId').lean();
            return project ? { project, task, authorId } : null;
        };
    }

    static async loadProject(projectId: unknown): Promise<TaskTarget | null> {
        if (!Types.ObjectId.isValid(String(projectId))) return null;
        const project: any = await Project.findById(projectId).select('createdById companyId').lean();
        return project ? { project } : null;
    }

    /** Services that only have ids: the session role is the account's role (as in the token). */
    private static async withRole(user: SessionUser): Promise<SessionUser> {
        if (user.role) return user;
        const account: any = await UserService.findById(user.userId);
        const role = account?.role;
        return { ...user, role: typeof role === 'string' ? role : role?.name };
    }

    private static sameCompany(companyId: string, target: TaskTarget): boolean {
        const companies = [target.project.companyId, target.task?.companyId].filter(Boolean).map(String);
        return companies.every((id) => id === String(companyId));
    }

    private static unchanged(current: unknown, next: unknown): boolean {
        const normal = (value: unknown): unknown => {
            if (value === undefined || value === '') return null;
            if (value instanceof Date) return value.toISOString();
            if (value instanceof Types.ObjectId) return String(value);
            if (Array.isArray(value)) return value.map(normal);
            if (value && typeof value === 'object') {
                if ((value as any)._id && Object.keys(value as object).length === 1) return String((value as any)._id);
                const plain = typeof (value as any).toObject === 'function' ? (value as any).toObject() : value;
                return Object.fromEntries(Object.entries(plain).filter(([key]) => key !== '_id' && key !== 'id').map(([key, v]) => [key, normal(v)]));
            }
            if (typeof value === 'string' && !Number.isNaN(Date.parse(value)) && /^\d{4}-\d{2}-\d{2}/.test(value)) return new Date(value).toISOString();
            return value;
        };
        return JSON.stringify(normal(current)) === JSON.stringify(normal(next));
    }

    /** ORG 5 shadow: logs task decisions that organization policies would change. */
    private static noteOrgDifference(actor: ProjectActor, relations: ProjectRelations, target: TaskTarget, actions: TaskAction[]): void {
        if (actor.org?.mode !== 'shadow') return;
        for (const action of actions) {
            const before = this.decide(actor, relations, target, action, false);
            const after = this.decide(actor, relations, target, action, true);
            if (before !== after) {
                noteRuleDifference(ORG_PERMISSIONS_RULE, {
                    reason: `${after ? 'ORG_WOULD_ALLOW' : 'ORG_WOULD_REFUSE'}.TASK_${action}`,
                    userId: actor.userId, companyId: actor.companyId, resourceType: 'TASK',
                    resourceId: idOf(target.task?._id) ?? idOf(target.project._id) ?? undefined,
                });
            }
        }
    }

    /** Shadow never changes a response, even when a lookup fails; enforce reports the failure. */
    private static async guarded<T>(check: () => Promise<T>, shadowFallback: T): Promise<T> {
        try {
            return await check();
        } catch (error: any) {
            if (this.mode() === 'enforce') throw error;
            logger.warn({ accessRule: RULE, mode: this.mode(), errorName: error?.name }, '[AccessRules] Task access lookup failed; request not affected');
            return shadowFallback;
        }
    }
}

export default TaskAccessService;
