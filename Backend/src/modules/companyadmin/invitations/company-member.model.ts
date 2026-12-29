import { Schema, model, Document, Types } from 'mongoose';
import { authContextInvalidationPlugin } from '../../../services/auth-context-cache.service';

// ─── Interfaces ───────────────────────────────────────────────────────────────

export type MemberStatus = 'ACTIVE' | 'INACTIVE' | 'SUSPENDED';
export type MemberType = 'EMPLOYEE' | 'CLIENT' | 'MANAGER';

export interface ICompanyMember {
    companyId: Types.ObjectId;
    userId: Types.ObjectId;
    roleId: Types.ObjectId;
    designationId: Types.ObjectId;
    memberType: MemberType;
    biometricId?: string | null;
    status: MemberStatus;
    joinedAt: Date;
    /** When the member stopped working here (status left ACTIVE). Null while active. */
    leftAt?: Date | null;

    // ── Company-specific permission overrides (PR 9) ─────────────────────────
    // An admin's grants and revocations for this person IN THIS COMPANY, as catalogue keys
    // (Permission names). `permissionVersion` absent: not migrated, the account-level fields
    // (User.grantedPermissions / revokedPermissions) are read under the compatibility policy
    // (membership-permissions.service.ts). Present (>= 1): these lists are authoritative for
    // this company, even when empty. Incremented on every change (revision checks).
    grantedPermissions?: string[];
    revokedPermissions?: string[];
    permissionVersion?: number;
    /** Set by the migration script when it copied the account-level overrides here. */
    permissionsMigratedAt?: Date | null;
    permissionsUpdatedAt?: Date | null;
    permissionsUpdatedBy?: Types.ObjectId | null;
    /** How membership-level storage began, and the account-level values at that moment (recoverable). */
    permissionsOrigin?: {
        kind: 'MIGRATION' | 'NEW_MEMBERSHIP' | 'ADMIN_EDIT' | 'HOME_CHANGE' | 'REJOIN';
        at: Date;
        runId?: string | null;
        legacyGranted?: string[];
        legacyRevoked?: string[];
    } | null;
}

export interface ICompanyMemberDocument extends ICompanyMember, Document { }

// ─── Schema ───────────────────────────────────────────────────────────────────

const companyMemberSchema = new Schema<ICompanyMemberDocument>(
    {
        companyId: {
            type: Schema.Types.ObjectId,
            ref: 'Company',
            required: true,
            index: true,
        },
        userId: {
            type: Schema.Types.ObjectId,
            ref: 'User',
            required: true,
            index: true,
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
            enum: ['EMPLOYEE', 'CLIENT', 'MANAGER'] satisfies MemberType[],
            required: true,
        },
        biometricId: {
            type: String,
            default: null,
        },
        status: {
            type: String,
            enum: ['ACTIVE', 'INACTIVE', 'SUSPENDED'] satisfies MemberStatus[],
            default: 'ACTIVE',
            required: true,
        },
        joinedAt: {
            type: Date,
            default: () => new Date(),
        },
        leftAt: {
            type: Date,
            default: null,
        },
        // PR 9. No defaults: an absent list means "not migrated", an empty one "nothing overridden".
        grantedPermissions: { type: [String], default: undefined },
        revokedPermissions: { type: [String], default: undefined },
        permissionVersion: { type: Number, min: 1 },
        permissionsMigratedAt: { type: Date },
        permissionsUpdatedAt: { type: Date },
        permissionsUpdatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
        permissionsOrigin: {
            type: new Schema(
                {
                    kind: { type: String, enum: ['MIGRATION', 'NEW_MEMBERSHIP', 'ADMIN_EDIT', 'HOME_CHANGE', 'REJOIN'], required: true },
                    at: { type: Date, required: true },
                    runId: { type: String, default: null },
                    legacyGranted: { type: [String], default: undefined },
                    legacyRevoked: { type: [String], default: undefined },
                },
                { _id: false }
            ),
            default: undefined,
        },
    },
    { timestamps: true }
);

// A key is never granted and revoked at once (revocation is the one kept by the services).
companyMemberSchema.path('revokedPermissions').validate(function (this: any, revoked: string[] | undefined) {
    const granted: string[] = this.grantedPermissions || [];
    return !revoked || !revoked.some((key) => granted.includes(key));
}, 'A permission cannot be both granted and revoked for the same membership');

// Unique: a user can only be a member of a company once
companyMemberSchema.index({ companyId: 1, userId: 1 }, { unique: true });
companyMemberSchema.index({ companyId: 1, status: 1 });
// PR 9: memberships of a company by migration state (preflight, migration, admin screens).
companyMemberSchema.index({ companyId: 1, permissionVersion: 1 });

// Biometric ID must be unique within a company if provided
companyMemberSchema.index(
    { companyId: 1, biometricId: 1 },
    // $type 'string' already skips null/missing; partial indexes don't support $ne.
    { unique: true, partialFilterExpression: { biometricId: { $type: 'string' } } }
);

// Keep the per-request auth cache in sync with membership status changes.
companyMemberSchema.plugin(authContextInvalidationPlugin('membership'));

export const CompanyMember = model<ICompanyMemberDocument>('CompanyMember', companyMemberSchema);
export default CompanyMember;
