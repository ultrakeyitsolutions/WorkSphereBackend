import { Schema, model } from 'mongoose';
import { ITeamDocument } from './team.types';
import '../companyadmin/invitations/designation/designation.model';

const teamSchema = new Schema<ITeamDocument>(
    {
        companyId: {
            type: Schema.Types.ObjectId,
            ref: 'Company',
            required: true,
            index: true,
        },
        name: {
            type: String,
            required: true,
            trim: true,
            maxlength: 150,
        },
        code: {
            type: String,
            trim: true,
            uppercase: true,
            default: null,
        },
        description: {
            type: String,
            trim: true,
            maxlength: 2000,
            default: null,
        },
        departmentId: {
            type: Schema.Types.ObjectId,
            ref: 'Designation',
            default: null,
            index: true,
        },
        departmentName: {
            type: String,
            trim: true,
            default: null,
        },
        // ORG 1D: link to the dedicated Department model. Additive: `departmentId` above keeps
        // referring to a Designation (legacy) until the department migration maps it. No default,
        // so teams that are not linked keep exactly the documents and responses they had.
        // Absent or null: the team belongs to no department (an unassigned team).
        organizationDepartmentId: {
            type: Schema.Types.ObjectId,
            ref: 'Department',
        },
        leadId: {
            type: Schema.Types.ObjectId,
            ref: 'User',
            default: null,
            index: true,
        },
        managerIds: [
            {
                type: Schema.Types.ObjectId,
                ref: 'User',
            },
        ],
        memberIds: [
            {
                type: Schema.Types.ObjectId,
                ref: 'User',
            },
        ],
        projectIds: [
            {
                type: Schema.Types.ObjectId,
                ref: 'Project',
            },
        ],
        isActive: {
            type: Boolean,
            default: true,
            index: true,
        },
        isArchived: {
            type: Boolean,
            default: false,
            index: true,
        },
        createdBy: {
            type: Schema.Types.ObjectId,
            ref: 'User',
            required: true,
        },
        // ORG 4: organization fields (additive; legacy teams simply lack them and keep working).
        color: { type: String, trim: true, default: undefined },
        icon: { type: String, trim: true, default: undefined },
        sortOrder: { type: Number, min: 0, default: undefined },
        /** Optimistic concurrency for team details and lifecycle changes made through the organization screens. */
        version: { type: Number, min: 0, default: undefined },
        /** Optimistic concurrency for lead, operator, member and reporting changes (ORG 4). */
        leadershipVersion: { type: Number, min: 0, default: undefined },
        updatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: undefined },
    },
    {
        timestamps: true,
    }
);

// Indexes
teamSchema.index({ companyId: 1, name: 1 }, { unique: true });
teamSchema.index({ companyId: 1, leadId: 1 });
teamSchema.index({ companyId: 1, managerIds: 1 });
teamSchema.index({ companyId: 1, memberIds: 1 });
teamSchema.index({ companyId: 1, projectIds: 1 });
teamSchema.index({ companyId: 1, isActive: 1, isArchived: 1 });
// ORG 1: teams of a department (counts, hierarchy, relationship scope).
teamSchema.index({ companyId: 1, organizationDepartmentId: 1 }, { partialFilterExpression: { organizationDepartmentId: { $type: 'objectId' } } });
// ORG 4: unmapped teams (no organization department) and the organization list ordering.
teamSchema.index({ companyId: 1, isArchived: 1, sortOrder: 1, name: 1 });

export const Team = model<ITeamDocument>('Team', teamSchema);
export default Team;
