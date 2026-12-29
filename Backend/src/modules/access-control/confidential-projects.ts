/**
 * Confidential projects reached only through a team (rule: project-write).
 *
 * ProjectService.canAccessProject already says a team link never opens a confidential
 * project; only a direct relationship (creator, in-charge, member, client) does. Scopes
 * that are built elsewhere (Manager Workspace, dashboard) apply the same here.
 *
 * Depends only on the project models and the rule switch, so any scope can use it.
 */
import { Types } from 'mongoose';
import { Project, ProjectClient, ProjectInCharge, ProjectSettings, ProjectTeamMember } from '../companyadmin/projects/project.model';
import { logger } from '../../config/logger';
import { applyRule, getRuleMode } from './access-rules';

/**
 * Removes from `projectIds` (in place) the confidential projects among `viaTeamOnly` that the
 * person has no direct relationship with. Off: nothing is looked up. Shadow: each is logged
 * and kept. Enforce: removed (and logged).
 */
export async function dropConfidentialReachedThroughTeams(
    companyId: string,
    userId: Types.ObjectId | string,
    projectIds: Set<string>,
    viaTeamOnly: Iterable<string>
): Promise<void> {
    const mode = getRuleMode('project-write');
    if (mode === 'off') return;
    try {
        await drop(companyId, userId, projectIds, viaTeamOnly);
    } catch (error: any) {
        // Shadow never changes a result, even when a lookup fails; enforce reports the failure.
        if (mode === 'enforce') throw error;
        logger.warn({ accessRule: 'project-write', mode, errorName: error?.name }, '[AccessRules] Confidential project lookup failed; result not affected');
    }
}

async function drop(
    companyId: string,
    userId: Types.ObjectId | string,
    projectIds: Set<string>,
    viaTeamOnly: Iterable<string>
): Promise<void> {
    const candidates = [...new Set(viaTeamOnly)].filter((id) => projectIds.has(id) && Types.ObjectId.isValid(id));
    if (candidates.length === 0) return;
    const confidential = await ProjectSettings.find({ projectId: { $in: candidates.map((id) => new Types.ObjectId(id)) }, isConfidential: true })
        .select('projectId').lean();
    if (confidential.length === 0) return;

    const ids = confidential.map((c: any) => c.projectId as Types.ObjectId);
    const user = new Types.ObjectId(String(userId));
    const [inCharge, members, clients, created] = await Promise.all([
        ProjectInCharge.find({ userId: user, projectId: { $in: ids } }).select('projectId').lean(),
        ProjectTeamMember.find({ userId: user, projectId: { $in: ids } }).select('projectId').lean(),
        ProjectClient.find({ userId: user, projectId: { $in: ids } }).select('projectId').lean(),
        Project.find({ _id: { $in: ids }, createdById: user }).select('_id').lean(),
    ]);
    const direct = new Set([
        ...inCharge.map((r: any) => String(r.projectId)),
        ...members.map((r: any) => String(r.projectId)),
        ...clients.map((r: any) => String(r.projectId)),
        ...created.map((p: any) => String(p._id)),
    ]);
    for (const id of ids.map(String)) {
        if (direct.has(id)) continue;
        const keep = applyRule('project-write', false, {
            reason: 'CONFIDENTIAL_PROJECT_VIA_TEAM', userId: String(user), companyId, resourceType: 'PROJECT', resourceId: id,
        });
        if (!keep) projectIds.delete(id);
    }
}
