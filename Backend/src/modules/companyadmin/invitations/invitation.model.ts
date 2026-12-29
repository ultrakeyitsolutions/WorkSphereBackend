import { Schema, model, Document, Types } from 'mongoose';

// ─── Interfaces ───────────────────────────────────────────────────────────────

/**
 * REVOKED = the member this invitation belonged to was removed/deleted from the
 * company. Revoked invitations are hidden from the invitation list and can never
 * be accepted, so a removed member cannot rejoin with an old link.
 */
export type InvitationStatus = 'PENDING' | 'ACCEPTED' | 'EXPIRED' | 'CANCELLED' | 'REVOKED';

export interface IInvitation {
    companyId: Types.ObjectId;
    email?: string;
    phoneNumber?: string;
    roleId: Types.ObjectId;
    designationId: Types.ObjectId;
    memberType: 'EMPLOYEE' | 'CLIENT' | 'MANAGER';
    invitedByUserId: Types.ObjectId;
    /** SHA-256 hash of the raw invitation token */
    tokenHash: string;
    previousTokenHashes?: string[];
    status: InvitationStatus;
    expiresAt: Date;
    acceptedUserId?: Types.ObjectId | null;
    acceptedAt?: Date | null;
    cancelledAt?: Date | null;
    revokedAt?: Date | null;
    revokedReason?: string | null;
    /** PR 7: what a Company Admin chose for a person invited as Manager, applied when they join. */
    managerSetup?: IInvitationManagerSetup | null;
}

export interface IInvitationManagerSetup {
    workspaceAccess: boolean;
    permissions: string[];
    teamIds: Types.ObjectId[];
    projectIds: Types.ObjectId[];
    employeeIds: Types.ObjectId[];
    accessLevel: 'READ_ONLY' | 'LIMITED' | 'FULL';
    assignmentPermissions: string[];
}

export interface IInvitationDocument extends IInvitation, Document { }

// ─── Schema ───────────────────────────────────────────────────────────────────

const invitationSchema = new Schema<IInvitationDocument>(
    {
        companyId: {
            type: Schema.Types.ObjectId,
            ref: 'Company',
            required: true,
            index: true,
        },
        email: {
            type: String,
            trim: true,
            lowercase: true,
        },
        phoneNumber: {
            type: String,
            trim: true,
        },
        roleId: {
            type: Schema.Types.ObjectId,
            ref: 'CompanyRole',
            required: true,
        },
        designationId: {
            type: Schema.Types.ObjectId,
            ref: 'Designation',
            required: true,
        },
        memberType: {
            type: String,
            enum: ['EMPLOYEE', 'CLIENT', 'MANAGER'],
            required: true,
        },
        managerSetup: {
            type: new Schema(
                {
                    workspaceAccess: { type: Boolean, default: false },
                    permissions: { type: [String], default: [] },
                    teamIds: { type: [Schema.Types.ObjectId], default: [] },
                    projectIds: { type: [Schema.Types.ObjectId], default: [] },
                    employeeIds: { type: [Schema.Types.ObjectId], default: [] },
                    accessLevel: { type: String, enum: ['READ_ONLY', 'LIMITED', 'FULL'], default: 'READ_ONLY' },
                    assignmentPermissions: { type: [String], default: [] },
                },
                { _id: false }
            ),
            default: null,
        },
        invitedByUserId: {
            type: Schema.Types.ObjectId,
            ref: 'User',
            required: true,
        },
        tokenHash: {
            type: String,
            required: true,
            unique: true,
            index: true,
        },
        previousTokenHashes: {
            type: [String],
            default: [],
            index: true,
        },
        status: {
            type: String,
            enum: ['PENDING', 'ACCEPTED', 'EXPIRED', 'CANCELLED', 'REVOKED'] satisfies InvitationStatus[],
            default: 'PENDING',
            required: true,
        },
        expiresAt: {
            type: Date,
            required: true,
            index: true,
        },
        acceptedUserId: {
            type: Schema.Types.ObjectId,
            ref: 'User',
            default: null,
        },
        acceptedAt: {
            type: Date,
            default: null,
        },
        cancelledAt: {
            type: Date,
            default: null,
        },
        revokedAt: {
            type: Date,
            default: null,
        },
        revokedReason: {
            type: String,
            default: null,
        },
    },
    { timestamps: true }
);

// Index for looking up pending invitations by email/phone under a company
invitationSchema.index({ companyId: 1, email: 1, status: 1 });
invitationSchema.index({ companyId: 1, phoneNumber: 1, status: 1 });
invitationSchema.index({ companyId: 1, status: 1, expiresAt: 1 });

// Hard guarantee against duplicate invitations: at most ONE pending invitation per
// email (and per phone) inside a company, even under concurrent requests.
// NOTE: if production already holds duplicate PENDING rows, this index build fails
// (logged by mongoose) — run scripts/dedupe-pending-invitations.ts first.
invitationSchema.index(
    { companyId: 1, email: 1 },
    { unique: true, name: 'uniq_pending_invite_email', partialFilterExpression: { status: 'PENDING', email: { $type: 'string' } } }
);
invitationSchema.index(
    { companyId: 1, phoneNumber: 1 },
    { unique: true, name: 'uniq_pending_invite_phone', partialFilterExpression: { status: 'PENDING', phoneNumber: { $type: 'string' } } }
);

export const Invitation = model<IInvitationDocument>('Invitation', invitationSchema);
export default Invitation;
