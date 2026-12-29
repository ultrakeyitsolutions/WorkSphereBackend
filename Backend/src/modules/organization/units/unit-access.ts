/**
 * What the caller may do in one unit: they lead it (unit.service.ts), its module is open to them and
 * the switch is On (unit.permissions.ts). Company Admins need no switch. Checked on every request.
 */
import { Types } from 'mongoose';
import { AppError } from '../../../utils/AppError';
import { legacyModuleDecision } from '../../../middleware/module-access.middleware';
import { ProjectAccessService } from '../../access-control/project-access.service';
import { switchedOff, switchesOn, switchOf, type SwitchState } from '../../access-control/access-switches';
import type { ModuleKey } from '../../companyadmin/module-access/module-access.types';
import type { AuthenticatedRequest } from '../../auth/auth.types';
import { projectReach } from '../../manager/services/report-access.service';
import type { ManagerAccessScope } from '../../manager/services/team-access.service';
import { FeatureAccessService } from '../../companyadmin/settings/feature-access.service';
import { Team } from '../../teams/team.model';
import { type ChartViewer, resolveChartViewer } from '../chart/org-chart.service';
import { fail } from '../department-management.service';
import { UNIT_ATTENDANCE_VIEW, UNIT_CORRECTION_REVIEW, UNIT_LEAVE_REVIEW, UNIT_SWITCHES, UNIT_WORK_VIEW } from './unit.permissions';
import { OrganizationUnitService, type UnitKind } from './unit.service';

export interface UnitRights { work: boolean; projects: boolean; attendance: boolean; leaveReview: boolean; correctionReview: boolean }

export class UnitAccess {
    private constructor(private readonly req: AuthenticatedRequest, readonly viewer: ChartViewer) {}

    static async of(req: AuthenticatedRequest): Promise<UnitAccess> {
        if (!req.user?.userId || !req.user.companyId) throw AppError.badRequest('Company context required');
        return new UnitAccess(req, await resolveChartViewer(String(req.user.userId), String(req.user.companyId)));
    }

    requireLeader(): this {
        if (this.viewer.scope === 'NONE') throw fail(404, 'Not found', 'UNIT_NOT_FOUND');
        return this;
    }

    private async module(key: ModuleKey) { return legacyModuleDecision(this.req, key); }

    private async state(key: string): Promise<SwitchState> {
        if (this.viewer.isAdmin) return 'ON';
        if (!await switchesOn(this.viewer.companyId)) return 'DEFAULT';
        return switchOf(await ProjectAccessService.actor(this.req.user as any), key);
    }

    private async correctionsEnabled() { return (await FeatureAccessService.checkAccess(this.viewer.companyId, 'enableAttendanceAdjustments')).allowed; }

    async may(key: string): Promise<boolean> {
        const page = UNIT_SWITCHES.find((u) => u.key === key)!.page;
        if (await this.state(key) !== 'ON' || !(await this.module(page)).allowed) return false;
        return key !== UNIT_CORRECTION_REVIEW || this.correctionsEnabled();
    }

    async require(key: string): Promise<void> {
        if (await this.may(key)) return;
        const module = await this.module(UNIT_SWITCHES.find((u) => u.key === key)!.page);
        if (!module.allowed) throw new AppError(module.http?.message ?? 'This module is not available to you.', 403, { code: 'MODULE_ACCESS_RESTRICTED' });
        if (await this.state(key) === 'OFF') throw switchedOff();
        throw new AppError('Your administrator has not given you access to this.', 403, { code: 'UNIT_ACCESS_NOT_GRANTED' });
    }

    async rights(): Promise<UnitRights> {
        const [work, attendance, leaveReview, correctionReview] = await Promise.all([UNIT_WORK_VIEW, UNIT_ATTENDANCE_VIEW, UNIT_LEAVE_REVIEW, UNIT_CORRECTION_REVIEW].map((k) => this.may(k)));
        return { work, projects: work && (await this.module('projects')).allowed, attendance, leaveReview, correctionReview };
    }

    /**
     * The unit as the scope the existing analytics and reports calculate with, so their numbers are
     * the same everywhere. It carries no manager permission and gives no write access.
     */
    async scope(kind: UnitKind, id: string): Promise<ManagerAccessScope> {
        const { viewer } = this;
        const unit = await OrganizationUnitService.unit(viewer, kind, id);
        const oid = (ids: Iterable<string>) => [...new Set(ids)].map((x) => new Types.ObjectId(x));
        const teamIds = oid(unit.teams.map((t) => t.id));
        const [reach, linked] = await Promise.all([
            projectReach(viewer.userId, viewer.companyId),
            Team.find({ _id: { $in: teamIds }, companyId: viewer.companyId }).distinct('projectIds'),
        ]);
        const hidden = viewer.isAdmin ? [] : reach.hidden;
        const employees = oid(unit.people.filter((p) => p.status === 'ACTIVE').map((p) => p.userId));
        const projects = oid(linked.map(String).filter((p) => reach.company.has(p) && !hidden.includes(p)));
        return {
            companyId: new Types.ObjectId(viewer.companyId), managerId: new Types.ObjectId(viewer.userId),
            isCompanyAdmin: viewer.isAdmin, isSuperAdmin: false, isSuspended: false, permissions: [], isManagerIdentity: false, hasPermissionRecord: false,
            primaryTeamIds: teamIds, additionalTeamIds: [], allTeamIds: teamIds,
            directEmployeeIds: [], teamEmployeeIds: employees, allAccessibleEmployeeIds: employees,
            explicitProjectIds: [], teamProjectIds: projects, allAccessibleProjectIds: projects, hiddenProjectIds: oid(hidden),
            writeAccess: { teams: {}, employees: {}, projects: {} }, version: 0, cachedAt: 0,
        };
    }
}
