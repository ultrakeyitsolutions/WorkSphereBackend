/**
 * Department history (ORG 2D): one record per successful management operation.
 *
 * Written in the same transaction as the department change (DepartmentManagementService), so a
 * failed or rolled-back operation leaves no record, and a committed one always has its record.
 * Company-scoped; records are never updated or deleted by the application.
 */
import { Schema, model, Document, Types } from 'mongoose';
import { DEPARTMENT_HISTORY_ACTIONS, DepartmentFieldChange, DepartmentHistoryAction } from './department.types';

/** ORG 3: the person whose position changed (leadership actions only). */
export interface IDepartmentLeadershipChange {
    companyMemberId: Types.ObjectId;
    membershipId: Types.ObjectId;
    fromPosition: string | null;
    toPosition: string | null;
    /** When the previous position started (a previous leader's tenure is heldSince → createdAt). */
    heldSince: Date | null;
    membershipCreated: boolean;
    /** The other person of a replacement or promotion swap. */
    relatedCompanyMemberId: Types.ObjectId | null;
    leadershipVersion: number;
}

export interface IDepartmentHistory {
    companyId: Types.ObjectId;
    departmentId: Types.ObjectId;
    actorId: Types.ObjectId | null;
    action: DepartmentHistoryAction;
    changes: DepartmentFieldChange[];
    reason: string | null;
    version: number;
    leadership?: IDepartmentLeadershipChange | null;
    createdAt?: Date;
}

export interface IDepartmentHistoryDocument extends IDepartmentHistory, Document {}

const changeSchema = new Schema<DepartmentFieldChange>(
    { field: { type: String, required: true }, from: { type: Schema.Types.Mixed, default: null }, to: { type: Schema.Types.Mixed, default: null } },
    { _id: false }
);

const leadershipChangeSchema = new Schema<IDepartmentLeadershipChange>(
    {
        companyMemberId: { type: Schema.Types.ObjectId, ref: 'CompanyMember', required: true },
        membershipId: { type: Schema.Types.ObjectId, ref: 'DepartmentMembership', required: true },
        fromPosition: { type: String, default: null },
        toPosition: { type: String, default: null },
        heldSince: { type: Date, default: null },
        membershipCreated: { type: Boolean, default: false },
        relatedCompanyMemberId: { type: Schema.Types.ObjectId, ref: 'CompanyMember', default: null },
        leadershipVersion: { type: Number, required: true, min: 0 },
    },
    { _id: false }
);

const departmentHistorySchema = new Schema<IDepartmentHistoryDocument>(
    {
        companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true },
        departmentId: { type: Schema.Types.ObjectId, ref: 'Department', required: true },
        actorId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        action: { type: String, enum: DEPARTMENT_HISTORY_ACTIONS, required: true },
        changes: { type: [changeSchema], default: [] },
        reason: { type: String, trim: true, maxlength: 500, default: null },
        version: { type: Number, required: true, min: 0 },
        leadership: { type: leadershipChangeSchema, default: null },
    },
    { timestamps: { createdAt: true, updatedAt: false }, versionKey: false }
);

departmentHistorySchema.index({ companyId: 1, departmentId: 1, createdAt: -1, _id: -1 }, { name: 'company_department_history' });
// ORG 12C: company-wide recent activity and trends (additive index).
departmentHistorySchema.index({ companyId: 1, createdAt: -1, _id: -1 }, { name: 'company_history_recent' });

export const DepartmentHistory = model<IDepartmentHistoryDocument>('DepartmentHistory', departmentHistorySchema);
export default DepartmentHistory;
