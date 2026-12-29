import { Schema, model } from 'mongoose';
import { IUserDocument } from './user.types';
import { authContextInvalidationPlugin } from '../../services/auth-context-cache.service';
import '../roles/role.model';
import '../super-admin/companies/company.model';

const userSchema = new Schema<IUserDocument>(
    {
        name: {
            type: String,
            required: true,
            trim: true,
        },
        email: {
            type: String,
            required: true,
            unique: true,
            trim: true,
            lowercase: true,
        },
        phoneNumber: {
            type: String,
            default: null,
            trim: true,
        },
        avatar: {
            type: String,
            default: null,
            trim: true,
        },
        password: {
            type: String,
            required: true,
            // Never loaded unless asked for with .select('+password'), so the
            // hash can't leak through a populate or an API response.
            select: false,
        },
        role: {
            type: Schema.Types.ObjectId,
            ref: 'Role',
            required: true,
        },
        companyId: {
            type: Schema.Types.ObjectId,
            ref: 'Company',
            default: null,
        },
        mustChangePassword: {
            type: Boolean,
            default: false,
        },
        isActive: {
            type: Boolean,
            default: true,
        },
        mfaEnabled: {
            type: Boolean,
            default: false,
        },
        platformRole: {
            type: String,
            enum: ['OWNER', 'SUPPORT', 'FINANCE', 'READ_ONLY'],
        },
        status: {
            type: String,
            enum: ['ACTIVE', 'INACTIVE', 'DEACTIVATED', 'SUSPENDED'],
            default: 'ACTIVE',
            required: true,
        },
        grantedPermissions: [
            {
                type: Schema.Types.ObjectId,
                ref: 'Permission',
            }
        ],
        revokedPermissions: [
            {
                type: Schema.Types.ObjectId,
                ref: 'Permission',
            }
        ],
        // PR 9 marker (see IUser.membershipPermissionsSince). No permission is stored here.
        membershipPermissionsSince: {
            type: Date,
            default: undefined,
        },
        isDeleted: {
            type: Boolean,
            default: false,
            index: true,
        },
        deletedAt: {
            type: Date,
            default: null,
        },
        deletedBy: {
            type: Schema.Types.ObjectId,
            ref: 'User',
            default: null,
        },
        deletionReason: {
            type: String,
            default: null,
        },
        accountStatus: {
            type: String,
            enum: ['ACTIVE', 'DELETED', 'SUSPENDED', 'RECOVERY_PENDING', 'RECOVERY_APPROVED', 'RECOVERY_REJECTED'],
            default: 'ACTIVE',
            index: true,
        },
        recoveryEligibleUntil: {
            type: Date,
            default: null,
        },
        restoredAt: {
            type: Date,
            default: null,
        },
        restoredBy: {
            type: Schema.Types.ObjectId,
            ref: 'User',
            default: null,
        },
        restoredViaRequestId: {
            type: Schema.Types.ObjectId,
            ref: 'AccountRecoveryRequest',
            default: null,
        },
    },
    {
        timestamps: true,
    }
);

userSchema.index({ email: 1, isDeleted: 1 });
// Company-scoped user queries (member counts, overviews, exports) — without it
// every one of them scans the whole users collection.
userSchema.index({ companyId: 1, isDeleted: 1, status: 1 });

// Keep the per-request auth cache in sync with user status/role changes.
userSchema.plugin(authContextInvalidationPlugin('user'));

export const User = model<IUserDocument>('User', userSchema);
export default User;
