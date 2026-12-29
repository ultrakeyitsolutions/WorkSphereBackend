import { Types } from 'mongoose';
import { ProjectInCharge, ProjectSettings, ProjectTeamMember } from '../../companyadmin/projects/project.model';
import { Team } from '../../teams/team.model';

/**
 * The projects assigned to a person: added directly (team member or in charge), or linked to a
 * team they belong to. As on the Projects page, a team link never opens a confidential project.
 * Projects they created are matched separately by the caller (createdById).
 */
export async function assignedProjectIds(companyId: Types.ObjectId, userId: Types.ObjectId): Promise<Types.ObjectId[]> {
    const [asMember, asInCharge, viaTeams] = await Promise.all([
        ProjectTeamMember.distinct('projectId', { userId }),
        ProjectInCharge.distinct('projectId', { userId }),
        Team.distinct('projectIds', {
            companyId,
            isArchived: false,
            $or: [{ memberIds: userId }, { leadId: userId }, { managerIds: userId }],
        }),
    ]);
    const ids = new Set<string>([...asMember, ...asInCharge].map(String));
    const teamOnly = viaTeams.filter((id) => id && !ids.has(String(id)));
    if (teamOnly.length) {
        const confidential = new Set((await ProjectSettings.distinct('projectId', { projectId: { $in: teamOnly }, isConfidential: true })).map(String));
        teamOnly.forEach((id) => { if (!confidential.has(String(id))) ids.add(String(id)); });
    }
    return [...ids].map((id) => new Types.ObjectId(id));
}
