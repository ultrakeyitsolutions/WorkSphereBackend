/**
 * Team positions (ORG 4B): the organizational position of one person in one team, with when,
 * by whom and why it was given, whom the person reports to, and its end.
 *
 * Not a second source of team membership. Who is in a team stays where it always was:
 * Team.leadId (the one primary lead) and Team.memberIds (the members), which every existing
 * access rule reads. A record here only describes a person who is in the team:
 *   TEAM_LEAD      the person in Team.leadId (at most one ACTIVE per team: unique index)
 *   TEAM_OPERATOR  a person in Team.memberIds with the operator position
 *   TEAM_MEMBER    a person in Team.memberIds (people without a record are members too)
 * A record whose person is no longer in the team is ended when the team is next changed
 * through the organization screens or the legacy team endpoints (TeamOrganizationService.reconcile).
 *
 * Positions grant nothing. The existing Team Lead behaviour (Team.leadId) is unchanged and
 * documented in docs/ORGANIZATION_FOUNDATION.md; operators and members have no extra rights.
 * Records are never deleted: ended ones are the history.
 */
import { Schema, model, Types, Document } from 'mongoose';

export const TEAM_POSITIONS = ['TEAM_LEAD', 'TEAM_OPERATOR', 'TEAM_MEMBER'] as const;
export type TeamPosition = (typeof TEAM_POSITIONS)[number];
export const TEAM_MEMBERSHIP_STATUSES = ['ACTIVE', 'ENDED'] as const;
export type TeamMembershipStatus = (typeof TEAM_MEMBERSHIP_STATUSES)[number];

export interface ITeamMembership {
    companyId: Types.ObjectId;
    teamId: Types.ObjectId;
    companyMemberId: Types.ObjectId;
    /** The person's user id (Team.leadId / Team.memberIds hold user ids). */
    userId: Types.ObjectId;
    position: TeamPosition;
    status: TeamMembershipStatus;
    /** When the current position started. */
    assignedAt: Date;
    assignedBy: Types.ObjectId | null;
    /** When the person joined the team (unchanged by position changes). */
    startDate: Date;
    endDate: Date | null;
    reason: string | null;
    endReason: string | null;
    /** TEAM_MEMBER only: the operator (CompanyMember id) they report to; null = the team lead. */
    reportsToCompanyMemberId: Types.ObjectId | null;
    /** TEAM_LEAD only: the lead was added to Team.managerIds by this assignment (removed again when it ends). */
    addedToManagers: boolean;
    version: number;
    createdAt?: Date;
    updatedAt?: Date;
}
export interface ITeamMembershipDocument extends ITeamMembership, Document {}

const schema = new Schema<ITeamMembershipDocument>(
    {
        companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true },
        teamId: { type: Schema.Types.ObjectId, ref: 'Team', required: true },
        companyMemberId: { type: Schema.Types.ObjectId, ref: 'CompanyMember', required: true },
        userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
        position: { type: String, enum: TEAM_POSITIONS, required: true },
        status: { type: String, enum: TEAM_MEMBERSHIP_STATUSES, default: 'ACTIVE', required: true },
        assignedAt: { type: Date, required: true, default: () => new Date() },
        assignedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        startDate: { type: Date, required: true, default: () => new Date() },
        endDate: { type: Date, default: null },
        reason: { type: String, trim: true, maxlength: 500, default: null },
        endReason: { type: String, trim: true, maxlength: 500, default: null },
        reportsToCompanyMemberId: { type: Schema.Types.ObjectId, ref: 'CompanyMember', default: null },
        addedToManagers: { type: Boolean, default: false },
        version: { type: Number, default: 0, min: 0 },
    },
    { timestamps: true }
);

// One active position per person per team.
schema.index({ teamId: 1, companyMemberId: 1 }, { unique: true, partialFilterExpression: { status: 'ACTIVE' }, name: 'active_team_position_unique' });
// One active primary lead per team.
schema.index({ teamId: 1 }, { unique: true, partialFilterExpression: { status: 'ACTIVE', position: 'TEAM_LEAD' }, name: 'active_team_lead_unique' });
schema.index({ companyId: 1, teamId: 1, status: 1, position: 1 });
schema.index({ companyId: 1, companyMemberId: 1, status: 1 });
schema.index({ companyId: 1, teamId: 1, reportsToCompanyMemberId: 1, status: 1 });

export const TeamMembership = model<ITeamMembershipDocument>('TeamMembership', schema);
export default TeamMembership;
