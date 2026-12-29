/**
 * Team history (ORG 4K): one record per organization change of a team, written in the same
 * transaction as the change (TeamOrganizationService). Company-scoped; never updated or deleted.
 * Records actor, company, department (at the time), team, the affected person with previous and
 * new position and reporting person, the reason and the time.
 */
import { Schema, model, Document, Types } from 'mongoose';
import { TEAM_HISTORY_ACTIONS, TeamHistoryAction } from './team-organization.types';

export interface ITeamHistory {
    companyId: Types.ObjectId;
    teamId: Types.ObjectId;
    departmentId: Types.ObjectId | null;
    actorId: Types.ObjectId | null;
    action: TeamHistoryAction;
    changes: { field: string; from: unknown; to: unknown }[];
    reason: string | null;
    version: number;
    leadershipVersion: number;
    subject: {
        companyMemberId: Types.ObjectId | null;
        fromPosition: string | null;
        toPosition: string | null;
        fromReportsTo: Types.ObjectId | null;
        toReportsTo: Types.ObjectId | null;
        heldSince: Date | null;
    } | null;
    relatedCompanyMemberId: Types.ObjectId | null;
    bulk: { count: number; companyMemberIds: Types.ObjectId[] } | null;
    createdAt?: Date;
}
export interface ITeamHistoryDocument extends ITeamHistory, Document {}

const schema = new Schema<ITeamHistoryDocument>(
    {
        companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true },
        teamId: { type: Schema.Types.ObjectId, ref: 'Team', required: true },
        departmentId: { type: Schema.Types.ObjectId, ref: 'Department', default: null },
        actorId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        action: { type: String, enum: TEAM_HISTORY_ACTIONS, required: true },
        changes: {
            type: [new Schema({ field: { type: String, required: true }, from: { type: Schema.Types.Mixed, default: null }, to: { type: Schema.Types.Mixed, default: null } }, { _id: false })],
            default: [],
        },
        reason: { type: String, trim: true, maxlength: 500, default: null },
        version: { type: Number, default: 0, min: 0 },
        leadershipVersion: { type: Number, default: 0, min: 0 },
        subject: {
            type: new Schema({
                companyMemberId: { type: Schema.Types.ObjectId, ref: 'CompanyMember', default: null },
                fromPosition: { type: String, default: null },
                toPosition: { type: String, default: null },
                fromReportsTo: { type: Schema.Types.ObjectId, ref: 'CompanyMember', default: null },
                toReportsTo: { type: Schema.Types.ObjectId, ref: 'CompanyMember', default: null },
                heldSince: { type: Date, default: null },
            }, { _id: false }),
            default: null,
        },
        relatedCompanyMemberId: { type: Schema.Types.ObjectId, ref: 'CompanyMember', default: null },
        bulk: {
            type: new Schema({ count: { type: Number, default: 0 }, companyMemberIds: { type: [Schema.Types.ObjectId], default: [] } }, { _id: false }),
            default: null,
        },
    },
    { timestamps: { createdAt: true, updatedAt: false }, versionKey: false }
);

schema.index({ companyId: 1, teamId: 1, createdAt: -1, _id: -1 }, { name: 'company_team_history' });
// ORG 12C: company-wide recent activity (additive index).
schema.index({ companyId: 1, createdAt: -1, _id: -1 }, { name: 'company_team_history_recent' });
schema.index({ companyId: 1, teamId: 1, action: 1, createdAt: -1 });

export const TeamHistory = model<ITeamHistoryDocument>('TeamHistory', schema);
export default TeamHistory;
