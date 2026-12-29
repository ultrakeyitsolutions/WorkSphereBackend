/**
 * Department membership history (ORG 7C / 7J): one record per membership change of one person in
 * one department, written in the same transaction as the change. Not a second membership system:
 * DepartmentMembership stays the only source of who belongs where; this keeps what it was before,
 * what it became, who did it, when and why. Records are never updated or deleted.
 */
import { Schema, model, Document, Types } from 'mongoose';

export const MEMBERSHIP_EVENT_ACTIONS = [
    'PRIMARY_ASSIGNED',
    'SECONDARY_ADDED',
    'PRIMARY_CHANGED',
    'CONVERTED_TO_SECONDARY',
    'MEMBERSHIP_SUSPENDED',
    'MEMBERSHIP_RESTORED',
    'MEMBERSHIP_ENDED',
    'BULK_ASSIGNED',
    'LEADERSHIP_ENDED',
] as const;
export type MembershipEventAction = (typeof MEMBERSHIP_EVENT_ACTIONS)[number];

export interface MembershipSnapshot {
    status: string;
    isPrimary: boolean;
    position: string;
}

export interface IMembershipEvent {
    companyId: Types.ObjectId;
    companyMemberId: Types.ObjectId;
    departmentId: Types.ObjectId;
    membershipId: Types.ObjectId;
    action: MembershipEventAction;
    before: MembershipSnapshot | null;
    after: MembershipSnapshot | null;
    actorId: Types.ObjectId | null;
    reason: string | null;
    /** Several records of one request share it (a primary change touches two memberships). */
    operationId: string;
    /** Organization permissions gained / lost by the person (estimate unless enforced). */
    permissionImpact: { gained: string[]; lost: string[]; basis: 'ENFORCED' | 'ESTIMATE' } | null;
    createdAt?: Date;
}

export interface IMembershipEventDocument extends IMembershipEvent, Document {}

const snapshot = new Schema<MembershipSnapshot>({ status: String, isPrimary: Boolean, position: String }, { _id: false });

const schema = new Schema<IMembershipEventDocument>(
    {
        companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true },
        companyMemberId: { type: Schema.Types.ObjectId, ref: 'CompanyMember', required: true },
        departmentId: { type: Schema.Types.ObjectId, ref: 'Department', required: true },
        membershipId: { type: Schema.Types.ObjectId, ref: 'DepartmentMembership', required: true },
        action: { type: String, enum: MEMBERSHIP_EVENT_ACTIONS, required: true },
        before: { type: snapshot, default: null },
        after: { type: snapshot, default: null },
        actorId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        reason: { type: String, trim: true, maxlength: 500, default: null },
        operationId: { type: String, required: true, maxlength: 64 },
        permissionImpact: {
            type: new Schema({ gained: [String], lost: [String], basis: { type: String, enum: ['ENFORCED', 'ESTIMATE'] } }, { _id: false }),
            default: null,
        },
    },
    { timestamps: { createdAt: true, updatedAt: false }, versionKey: false }
);

schema.index({ companyId: 1, companyMemberId: 1, createdAt: -1, _id: -1 }, { name: 'member_membership_history' });
schema.index({ companyId: 1, departmentId: 1, createdAt: -1, _id: -1 }, { name: 'department_membership_history' });
// ORG 12C: company-wide recent activity and membership trends (additive index).
schema.index({ companyId: 1, createdAt: -1, _id: -1 }, { name: 'company_membership_events_recent' });

export const MembershipEvent = model<IMembershipEventDocument>('DepartmentMembershipEvent', schema);
export default MembershipEvent;
