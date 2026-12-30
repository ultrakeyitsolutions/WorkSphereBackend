import { Schema, model } from 'mongoose';
import { ICompanyDocument } from './company.types';
import { authContextInvalidationPlugin } from '../../../services/auth-context-cache.service';
import { CloudinaryStorageProvider } from '../../../infrastructure/storage/providers/cloudinary-storage.provider';

const companySchema = new Schema<ICompanyDocument>(
    {
        tenantId: {
            type: String,
            unique: true,
            sparse: true,
            trim: true,
            index: true,
        },
        name: {
            type: String,
            required: true,
            trim: true,
        },
        slug: {
            type: String,
            required: true,
            unique: true,
            trim: true,
            lowercase: true,
        },
        domain: {
            type: String,
            trim: true,
            lowercase: true,
        },
        industry: {
            type: String,
            trim: true,
        },
        size: {
            type: String,
            enum: ['STARTUP', 'SME', 'ENTERPRISE'],
        },
        logoUrl: {
            type: String,
            trim: true,
            set: (val: string | null | undefined) => {
                if (typeof val === 'string' && val.startsWith('cloudinary://')) {
                    return CloudinaryStorageProvider.toHttpsDeliveryUrl(val);
                }
                return val;
            },
            get: (val: string | null | undefined) => {
                if (typeof val === 'string' && val.startsWith('cloudinary://')) {
                    return CloudinaryStorageProvider.toHttpsDeliveryUrl(val);
                }
                return val;
            },
        },
        adminId: {
            type: Schema.Types.ObjectId,
            ref: 'User',
        },
        subscriptionId: {
            type: Schema.Types.ObjectId,
            ref: 'Subscription',
        },
        status: {
            type: String,
            enum: ['ACTIVE', 'INACTIVE', 'SUSPENDED', 'DELETED'],
            default: 'ACTIVE',
            required: true,
        },
        isActive: {
            type: Boolean,
            default: true,
        },

        // Profile details
        companyEmail: {
            type: String,
            trim: true,
            lowercase: true,
            unique: true,
            sparse: true,
        },
        companyPhone: {
            type: String,
            trim: true,
        },
        website: {
            type: String,
            trim: true,
        },
        address: {
            type: String,
            trim: true,
        },
        city: {
            type: String,
            trim: true,
        },
        state: {
            type: String,
            trim: true,
        },
        country: {
            type: String,
            trim: true,
        },
        postalCode: {
            type: String,
            trim: true,
        },
        timezone: {
            type: String,
            trim: true,
        },
        currency: {
            type: String,
            trim: true,
        },

        // Suspension audit trail
        suspendedAt: {
            type: Date,
        },
        suspendedBy: {
            type: Schema.Types.ObjectId,
            ref: 'User',
        },
        suspensionReason: {
            type: String,
            trim: true,
        },

        // Soft delete audit trail
        deletedAt: {
            type: Date,
        },
        deletedBy: {
            type: Schema.Types.ObjectId,
            ref: 'User',
        },
        /** Set when the company's data was permanently erased (COMPANY_PURGE_AFTER_DAYS). */
        purgedAt: {
            type: Date,
            default: null,
        },

        /** Set for companies that signed up while approval was required. */
        signupStatus: {
            type: String,
            enum: ['PENDING', 'APPROVED', 'REJECTED', null],
            default: null,
        },

        /** Signed up and not paid yet: when the workspace locks. Kept in step by the Subscription model. */
        signupAccessEndsAt: { type: Date, default: null },

        // Activation audit trail
        activatedAt: {
            type: Date,
        },
        activatedBy: {
            type: Schema.Types.ObjectId,
            ref: 'User',
        },

        // ── Company-wise billing discount settings ──
        // When enabled, the company sees a discounted plan rate and proration
        // is applied on upgrades. When disabled, the company pays full amount.
        billingDiscountEnabled: {
            type: Boolean,
            default: false,
        },
        billingDiscountPercentage: {
            type: Number,
            default: 0,
            min: 0,
            max: 100,
        },
        billingProrationEnabled: {
            type: Boolean,
            default: true,
        },
    },
    {
        timestamps: true,
        toJSON: { getters: true },
        toObject: { getters: true },
    }
);

// ─── Indexes ──────────────────────────────────────────────────────────────────
companySchema.index({ domain: 1 });
companySchema.index({ signupStatus: 1 });

// Keep the per-request auth cache in sync with company status changes.
companySchema.plugin(authContextInvalidationPlugin('company'));

export const Company = model<ICompanyDocument>('Company', companySchema);
export default Company;
