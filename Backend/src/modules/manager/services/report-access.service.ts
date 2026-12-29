/**
 * Who may view or download each report, and which people, teams and projects it covers.
 *
 *   Company Admins   every report, the whole company
 *   switch On / Off  Settings → Permissions → Grant Access (REPORT_<type>_VIEW, REPORT_<type>_EXPORT)
 *   not set          managers: their manager permissions, as in Manager Workspace; anyone else: no
 *
 * A manager's report covers their manager scope. Anyone else's covers themselves, the teams they
 * lead or belong to and the active departments they lead: a switch never opens the whole company.
 * A manager who also leads a department gets the department in the reports switched On for them, not
 * through their manager permissions.
 */
import { NextFunction, Response } from 'express';
import { Types } from 'mongoose';
import { AppError } from '../../../utils/AppError';
import { ProjectAccessService } from '../../access-control/project-access.service';
import { switchedOff, switchesOn, switchOf, type SwitchState } from '../../access-control/access-switches';
import { Project, ProjectInCharge, ProjectSettings, ProjectTeamMember } from '../../companyadmin/projects/project.model';
import { Team } from '../../teams/team.model';
import { CompanyMember } from '../../companyadmin/invitations/company-member.model';
import { DepartmentMembership } from '../../organization/department-membership.model';
import { resolveChartViewer, structureOf } from '../../organization/chart/org-chart.service';
import { managerMay, normalizeReportType, reportPermission, REPORT_TYPES, REPORT_TYPE_KEYS, type ReportAction, type ReportTypeKey } from '../constants/report.constants';
import { requireManagerPermission, type ManagerRequest } from '../middleware/manager-access.middleware';
import { MANAGER_PERMISSIONS } from '../constants/manager.constants';
import { TeamAccessService, type ManagerAccessScope } from './team-access.service';

interface ReportUser { userId: string; companyId?: unknown; role?: string }
/** `type`: the name the screens use. */
export interface ReportAccess { type: string; label: string; view: boolean; export: boolean }

const isAdmin = (scope: ManagerAccessScope) => scope.isCompanyAdmin || scope.isSuperAdmin;
const unique = (ids: unknown[]) => [...new Set(ids.filter(Boolean).map(String))].map((id) => new Types.ObjectId(id));

/** The company's projects, those the person takes part in, and the confidential ones that stay closed to them. */
export async function projectReach(userId: unknown, companyId: unknown) {
    const [inCharge, member, created, projects] = await Promise.all([
        ProjectInCharge.find({ userId } as any).distinct('projectId'),
        ProjectTeamMember.find({ userId } as any).distinct('projectId'),
        Project.find({ companyId, createdById: userId } as any).distinct('_id'),
        Project.find({ companyId } as any).distinct('_id'),
    ]);
    const direct = new Set([...inCharge, ...member, ...created].map(String));
    // Confidential projects stay closed unless the person takes part in them, also as a colleague's task.
    const hidden = (await ProjectSettings.find({ projectId: { $in: projects }, isConfidential: true }).distinct('projectId')).map(String).filter((id) => !direct.has(id));
    return { direct, hidden, company: new Set(projects.map(String)) };
}

/** The teams a person leads, and the teams and people of the active departments they lead (sub-departments included). */
async function ledUnits(userId: string, companyId: string): Promise<{ leadsDepartment: boolean; teamIds: string[]; userIds: string[] }> {
    const viewer = await resolveChartViewer(userId, companyId);
    if (viewer.scope !== 'LEADER') return { leadsDepartment: false, teamIds: [], userIds: [] };
    const s = await structureOf(companyId);
    const departments = [...viewer.peopleDepts!].filter((id) => s.depts.get(id)?.status === 'ACTIVE');
    const inside = new Set(departments);
    const teamIds = [...viewer.peopleTeams!].filter((id) => viewer.ledTeams.has(id) || inside.has(s.teams.get(id)?.departmentId ?? ''));
    if (!departments.length) return { leadsDepartment: false, teamIds, userIds: [] };
    const members = await DepartmentMembership.find({ companyId, departmentId: { $in: departments }, status: 'ACTIVE' }).distinct('companyMemberId');
    const userIds = await CompanyMember.find({ companyId, _id: { $in: members }, status: 'ACTIVE' }).distinct('userId');
    return { leadsDepartment: true, teamIds, userIds: userIds.map(String) };
}

export class ReportAccessService {
    private static async switches(user: ReportUser): Promise<(key: string) => SwitchState> {
        if (!await switchesOn(user.companyId)) return () => 'DEFAULT';
        const actor = await ProjectAccessService.actor(user as any);
        return (key) => switchOf(actor, key);
    }

    /** Every report with what this person may do. `scope.permissions`: their manager permissions (none for others). */
    static async list(user: ReportUser, scope: ManagerAccessScope): Promise<ReportAccess[]> {
        const state = await this.switches(user);
        const held = new Set(scope.permissions);
        const may = (type: ReportTypeKey, action: ReportAction) => {
            if (isAdmin(scope)) return true;
            if (scope.isSuspended) return false;
            const own = state(reportPermission(type, action));
            return own === 'DEFAULT' ? managerMay(held, type, action) : own === 'ON';
        };
        return REPORT_TYPE_KEYS.map((type) => ({
            type: REPORT_TYPES[type].aliases[0], label: REPORT_TYPES[type].label, view: may(type, 'VIEW'), export: may(type, 'EXPORT'),
        }));
    }

    /** The scope of the Reports page, or of one report. Manager permissions count only for a manager of this company. */
    static async scopeFor(user: ReportUser, type?: ReportTypeKey): Promise<ManagerAccessScope> {
        const scope = await TeamAccessService.resolveScope(String(user.companyId), user.userId, user.role);
        if (isAdmin(scope) || scope.isSuspended) return scope;
        if (!scope.isManagerIdentity) return this.memberScope(scope);
        const state = await this.switches(user);
        const on = (key: ReportTypeKey) => state(reportPermission(key, 'VIEW')) === 'ON' || state(reportPermission(key, 'EXPORT')) === 'ON';
        if (!(type ? on(type) : REPORT_TYPE_KEYS.some(on)) || !await this.leadsDepartment(user)) return scope;
        const own = await this.memberScope(scope);
        const both = (key: 'allTeamIds' | 'primaryTeamIds' | 'directEmployeeIds' | 'teamEmployeeIds' | 'allAccessibleEmployeeIds' | 'explicitProjectIds' | 'teamProjectIds' | 'allAccessibleProjectIds') =>
            unique([...scope[key], ...own[key]]);
        const reachable = new Set(scope.allAccessibleProjectIds.map(String));
        return {
            ...scope, primaryTeamIds: both('primaryTeamIds'), allTeamIds: both('allTeamIds'), directEmployeeIds: both('directEmployeeIds'), teamEmployeeIds: both('teamEmployeeIds'),
            allAccessibleEmployeeIds: both('allAccessibleEmployeeIds'), explicitProjectIds: both('explicitProjectIds'), teamProjectIds: both('teamProjectIds'),
            allAccessibleProjectIds: both('allAccessibleProjectIds'), hiddenProjectIds: own.hiddenProjectIds!.filter((id) => !reachable.has(String(id))),
        };
    }

    /** Whether the person leads an active department now (as head, assistant head or acting). */
    static async leadsDepartment(user: ReportUser): Promise<boolean> {
        return (await ledUnits(user.userId, String(user.companyId))).leadsDepartment;
    }

    private static async memberScope(base: ManagerAccessScope): Promise<ManagerAccessScope> {
        const { companyId, managerId: userId } = base;
        const led = await ledUnits(String(userId), String(companyId));
        const [teams, { direct, hidden, company }] = await Promise.all([
            Team.find({ companyId, isActive: true, isArchived: false, $or: [{ leadId: userId }, { memberIds: userId }, { _id: { $in: led.teamIds } }] }).select('leadId memberIds projectIds').lean(),
            projectReach(userId, companyId),
        ]);
        const teamIds = teams.map((t) => t._id as Types.ObjectId);
        const employees = unique([userId, ...led.userIds, ...teams.flatMap((t) => [t.leadId, ...(t.memberIds ?? [])])]);
        const visible = (ids: unknown[]) => unique(ids).filter((id) => company.has(String(id)) && !hidden.includes(String(id)));
        const teamProjects = visible(teams.flatMap((t) => t.projectIds ?? []));
        const ownProjects = visible([...direct]);
        return {
            ...base, permissions: [], primaryTeamIds: teamIds, additionalTeamIds: [], allTeamIds: teamIds,
            directEmployeeIds: [userId], teamEmployeeIds: employees, allAccessibleEmployeeIds: employees,
            explicitProjectIds: ownProjects, teamProjectIds: teamProjects, allAccessibleProjectIds: unique([...ownProjects, ...teamProjects]),
            hiddenProjectIds: hidden.map((id) => new Types.ObjectId(id)),
        };
    }

    /** Refuses unless this person may do `action` with the report. */
    static async authorize(user: ReportUser, scope: ManagerAccessScope, type: ReportTypeKey, action: ReportAction): Promise<void> {
        const row = (await this.list(user, scope)).find((r) => r.type === REPORT_TYPES[type].aliases[0])!;
        if (action === 'VIEW' ? row.view : row.export) return;
        if ((await this.switches(user))(reportPermission(type, action)) === 'OFF') throw switchedOff();
        throw new AppError(`Your administrator has not given you access to ${action === 'VIEW' ? 'view' : 'download'} this report.`, 403, { code: 'REPORT_NOT_ALLOWED' });
    }

    /**
     * Guard of the Manager Workspace reports: the switch decides when it is set, otherwise the
     * manager permission, as before. Without `type` it is read from ?reportType (download).
     */
    static guard(action: ReportAction, type?: ReportTypeKey) {
        return async (req: ManagerRequest, res: Response, next: NextFunction) => {
            try {
                const scope = req.managerScope;
                const report = type ?? normalizeReportType(String(req.query.reportType || 'TEAM_PERFORMANCE'));
                if (scope && report && req.user && !isAdmin(scope)) {
                    const state = (await this.switches(req.user as any))(reportPermission(report, action));
                    if (state === 'OFF') throw switchedOff();
                    if (state === 'ON') { req.reportGranted = true; return next(); }
                }
                return requireManagerPermission(action === 'EXPORT' || !report ? MANAGER_PERMISSIONS.REPORTS_EXPORT : REPORT_TYPES[report].permission)(req, res, next);
            } catch (error) {
                return next(error);
            }
        };
    }
}
