/**
 * One document per company that every department management transaction writes first
 * (ORG 2C). Two concurrent transactions of the same company therefore conflict on it, and
 * MongoDB retries the later one, which then re-reads the hierarchy, names and dependencies
 * committed by the first. This is what keeps concurrent moves from closing a cycle and
 * concurrent archive/create pairs from leaving an active child under an archived parent.
 */
import { Schema, model, Types } from 'mongoose';

export interface IOrganizationLock {
    companyId: Types.ObjectId;
    seq: number;
}

const organizationLockSchema = new Schema<IOrganizationLock>(
    {
        companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true },
        seq: { type: Number, default: 0 },
    },
    { timestamps: false, versionKey: false }
);

organizationLockSchema.index({ companyId: 1 }, { unique: true, name: 'company_unique' });

export const OrganizationLock = model<IOrganizationLock>('OrganizationLock', organizationLockSchema);
export default OrganizationLock;
