/**
 * Organization transfer history (ORG 6E / 6F): one record per completed transfer or swap, written
 * in the same transaction as the change. Company-scoped; never updated or deleted. Keeps the actor,
 * reason, the previous and resulting relationships of every person and the permission impact
 * shown in the confirmation. Team and department histories keep their own records as well.
 */
import { Schema, model, Document, Types } from 'mongoose';

export interface IOrgTransfer {
    companyId: Types.ObjectId;
    operation: 'TRANSFER' | 'SWAP';
    kind: string;
    mode: string | null;
    summary: string;
    actorId: Types.ObjectId | null;
    /** How the actor was authorized: COMPANY_ADMIN or DELEGATED (an organization capability). */
    authorizedAs: 'COMPANY_ADMIN' | 'DELEGATED' | 'APPROVAL';
    /** ORG 9: the approved request this transfer carried out (authorizedAs APPROVAL). */
    approvalRequestId?: Types.ObjectId | null;
    reason: string | null;
    subjects: Array<{
        companyMemberId: Types.ObjectId;
        userId: Types.ObjectId;
        before: unknown;
        after: unknown;
        gained: string[];
        lost: string[];
    }>;
    teamIds: Types.ObjectId[];
    departmentIds: Types.ObjectId[];
    input: unknown;
    impactBasis: 'ENFORCED' | 'ESTIMATE';
    createdAt?: Date;
}
export interface IOrgTransferDocument extends IOrgTransfer, Document {}

const schema = new Schema<IOrgTransferDocument>(
    {
        companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true },
        operation: { type: String, enum: ['TRANSFER', 'SWAP'], required: true },
        kind: { type: String, required: true },
        mode: { type: String, default: null },
        summary: { type: String, trim: true, maxlength: 500, required: true },
        actorId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        authorizedAs: { type: String, enum: ['COMPANY_ADMIN', 'DELEGATED', 'APPROVAL'], default: 'COMPANY_ADMIN' },
        approvalRequestId: { type: Schema.Types.ObjectId, ref: 'OrgApprovalRequest', default: null },
        reason: { type: String, trim: true, maxlength: 500, default: null },
        subjects: {
            type: [new Schema({
                companyMemberId: { type: Schema.Types.ObjectId, ref: 'CompanyMember', required: true },
                userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
                before: { type: Schema.Types.Mixed, default: null },
                after: { type: Schema.Types.Mixed, default: null },
                gained: { type: [String], default: [] },
                lost: { type: [String], default: [] },
            }, { _id: false })],
            default: [],
        },
        teamIds: { type: [Schema.Types.ObjectId], default: [] },
        departmentIds: { type: [Schema.Types.ObjectId], default: [] },
        input: { type: Schema.Types.Mixed, default: null },
        impactBasis: { type: String, enum: ['ENFORCED', 'ESTIMATE'], default: 'ESTIMATE' },
    },
    { timestamps: { createdAt: true, updatedAt: false }, versionKey: false }
);

schema.index({ companyId: 1, createdAt: -1, _id: -1 }, { name: 'company_transfers' });
schema.index({ companyId: 1, 'subjects.companyMemberId': 1, createdAt: -1 }, { name: 'person_transfers' });
schema.index({ companyId: 1, teamIds: 1, createdAt: -1 }, { name: 'team_transfers' });
schema.index({ companyId: 1, departmentIds: 1, createdAt: -1 }, { name: 'department_transfers' });

export const OrgTransfer = model<IOrgTransferDocument>('OrgTransfer', schema);
export default OrgTransfer;
