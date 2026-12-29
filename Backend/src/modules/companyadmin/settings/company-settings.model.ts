import { Schema, model } from 'mongoose';
import { ICompanySettingsDocument } from './company-settings.types';
import { BREAK_TYPES } from '../../attendance/breaks/break.rules';

export const DEFAULT_GENERAL_SETTINGS = {
    timezone: 'UTC',
    currency: 'USD',
    dateFormat: 'DD/MM/YYYY' as const,
    language: 'en',
};

export const DEFAULT_FEATURE_FLAGS = {
    enableLiveMonitoring: true,
    enableDetailedMonitoring: true,
    enableQuickMeetings: true,
    enableChat: true,
    enableAttendanceAdjustments: true,
    enableTimesheets: true,
    enableTaskAttachments: true,
    enableEscalations: true,
    enableManagerDashboard: true,
};

export const DEFAULT_ATTENDANCE_POLICIES = {
    allowSelfServiceCheckIn: true,
    allowAttendanceAdjustments: true,
    requireGeofencing: false,
    requireBiometric: false,
    autoCheckOut: false,
    autoCheckOutTime: '20:00',
    overtimeThresholdMinutes: 480, // 8 hours
    halfDayThresholdMinutes: 240,   // 4 hours
    compOffEnabled: true,           // working a holiday / week-off earns a comp-off (after approval)
    compOffExpiryDays: 90,          // unspent comp-off lapses this many days after the day worked
};

export const DEFAULT_SECURITY_POLICIES = {
    minPasswordLength: 8,
    enforceAdminMfa: false,
    sessionTimeoutMinutes: 1440, // 24 hours
};

export const DEFAULT_EMAIL_SETTINGS = {
    mode: 'PLATFORM' as const,
    senderEmail: null,
    senderName: null,
    replyTo: null,
    isVerified: false,
    verifiedAt: null,
    verificationCodeHash: null,
    verificationCodeExpiresAt: null,
    verificationAttempts: 0,
    smtp: null,
};

const generalSettingsSchema = new Schema(
    {
        timezone: { type: String, default: DEFAULT_GENERAL_SETTINGS.timezone, trim: true },
        currency: { type: String, default: DEFAULT_GENERAL_SETTINGS.currency, trim: true },
        dateFormat: {
            type: String,
            enum: ['DD/MM/YYYY', 'MM/DD/YYYY', 'YYYY-MM-DD', 'DD-MM-YYYY'],
            default: DEFAULT_GENERAL_SETTINGS.dateFormat,
        },
        language: { type: String, default: DEFAULT_GENERAL_SETTINGS.language, trim: true },
    },
    { _id: false }
);

const featureFlagsSchema = new Schema(
    {
        enableLiveMonitoring: { type: Boolean, default: DEFAULT_FEATURE_FLAGS.enableLiveMonitoring },
        enableDetailedMonitoring: { type: Boolean, default: DEFAULT_FEATURE_FLAGS.enableDetailedMonitoring },
        enableQuickMeetings: { type: Boolean, default: DEFAULT_FEATURE_FLAGS.enableQuickMeetings },
        enableChat: { type: Boolean, default: DEFAULT_FEATURE_FLAGS.enableChat },
        enableAttendanceAdjustments: { type: Boolean, default: DEFAULT_FEATURE_FLAGS.enableAttendanceAdjustments },
        enableTimesheets: { type: Boolean, default: DEFAULT_FEATURE_FLAGS.enableTimesheets },
        enableTaskAttachments: { type: Boolean, default: DEFAULT_FEATURE_FLAGS.enableTaskAttachments },
        enableEscalations: { type: Boolean, default: DEFAULT_FEATURE_FLAGS.enableEscalations },
        enableManagerDashboard: { type: Boolean, default: DEFAULT_FEATURE_FLAGS.enableManagerDashboard },
    },
    { _id: false }
);

const breakPolicySchema = new Schema(
    {
        enabled: { type: Boolean, default: true },
        dailyLimitMinutes: { type: Number, default: null, min: 1, max: 1440 },
        types: [
            new Schema(
                {
                    type: { type: String, enum: BREAK_TYPES, required: true },
                    enabled: { type: Boolean, default: true },
                    limitMinutes: { type: Number, default: null, min: 1, max: 1440 },
                    paid: { type: Boolean, default: false },
                },
                { _id: false, suppressReservedKeysWarning: true }
            ),
        ],
    },
    { _id: false }
);

const attendancePoliciesSchema = new Schema(
    {
        allowSelfServiceCheckIn: { type: Boolean, default: DEFAULT_ATTENDANCE_POLICIES.allowSelfServiceCheckIn },
        allowAttendanceAdjustments: { type: Boolean, default: DEFAULT_ATTENDANCE_POLICIES.allowAttendanceAdjustments },
        requireGeofencing: { type: Boolean, default: DEFAULT_ATTENDANCE_POLICIES.requireGeofencing },
        requireBiometric: { type: Boolean, default: DEFAULT_ATTENDANCE_POLICIES.requireBiometric },
        autoCheckOut: { type: Boolean, default: DEFAULT_ATTENDANCE_POLICIES.autoCheckOut },
        autoCheckOutTime: { type: String, default: DEFAULT_ATTENDANCE_POLICIES.autoCheckOutTime },
        overtimeThresholdMinutes: { type: Number, default: DEFAULT_ATTENDANCE_POLICIES.overtimeThresholdMinutes },
        halfDayThresholdMinutes: { type: Number, default: DEFAULT_ATTENDANCE_POLICIES.halfDayThresholdMinutes },
        compOffEnabled: { type: Boolean, default: DEFAULT_ATTENDANCE_POLICIES.compOffEnabled },
        compOffExpiryDays: { type: Number, default: DEFAULT_ATTENDANCE_POLICIES.compOffExpiryDays, min: 0, max: 730 },
        // Unset until the company saves a break policy (see resolveBreakPolicy for the defaults)
        breaks: { type: breakPolicySchema, default: undefined },
    },
    { _id: false }
);

const securityPoliciesSchema = new Schema(
    {
        minPasswordLength: { type: Number, default: DEFAULT_SECURITY_POLICIES.minPasswordLength, min: 8, max: 64 },
        enforceAdminMfa: { type: Boolean, default: DEFAULT_SECURITY_POLICIES.enforceAdminMfa },
        sessionTimeoutMinutes: { type: Number, default: DEFAULT_SECURITY_POLICIES.sessionTimeoutMinutes, min: 15, max: 43200 },
    },
    { _id: false }
);

import { DEFAULT_COMPANY_THEME, DEFAULT_LIGHT_PALETTE, DEFAULT_DARK_PALETTE } from './company-theme.types';

const paletteSubSchema = new Schema(
    {
        sidebarBackground: { type: String, trim: true },
        sidebarText: { type: String, trim: true },
        sidebarMutedText: { type: String, trim: true },
        sidebarIcon: { type: String, trim: true },
        sidebarHoverBackground: { type: String, trim: true },
        sidebarHoverForeground: { type: String, trim: true },
        sidebarActiveBackground: { type: String, trim: true },
        sidebarActiveForeground: { type: String, trim: true },
        sidebarBorder: { type: String, trim: true },

        appBackground: { type: String, trim: true },
        cardBackground: { type: String, trim: true },
        cardForeground: { type: String, trim: true },

        brandPrimary: { type: String, trim: true },
        brandOnPrimary: { type: String, trim: true },
        buttonPrimaryBackground: { type: String, trim: true },
        buttonPrimaryForeground: { type: String, trim: true },
        buttonSecondaryBackground: { type: String, trim: true },
        buttonSecondaryForeground: { type: String, trim: true },

        inputBackground: { type: String, trim: true },
        inputForeground: { type: String, trim: true },
        inputBorder: { type: String, trim: true },
        focusRing: { type: String, trim: true },

        textPrimary: { type: String, trim: true },
        textSecondary: { type: String, trim: true },
        textMuted: { type: String, trim: true },
        borderColor: { type: String, trim: true },
        dividerColor: { type: String, trim: true },
        linkColor: { type: String, trim: true },

        successColor: { type: String, trim: true },
        warningColor: { type: String, trim: true },
        errorColor: { type: String, trim: true },
        infoColor: { type: String, trim: true },
    },
    { _id: false }
);

/**
 * The company's raw brand colours (what an admin picked). Accessible light/dark tokens are generated
 * from these at runtime by the frontend theme engine, so improving the rules updates every company.
 */
const brandSubSchema = new Schema(
    {
        primary: { type: String, trim: true, maxlength: 9 },
        secondary: { type: String, trim: true, maxlength: 9 },
        text: { type: String, trim: true, maxlength: 9, default: null },
        textSecondary: { type: String, trim: true, maxlength: 9, default: null },
    },
    { _id: false }
);

const themeSchema = new Schema(
    {
        version: { type: Number, default: 1 },
        brand: { type: brandSubSchema, default: null },
        light: {
            type: paletteSubSchema,
            default: () => ({ ...DEFAULT_LIGHT_PALETTE }),
        },
        dark: {
            type: paletteSubSchema,
            default: () => ({ ...DEFAULT_DARK_PALETTE }),
        },
        updatedAt: { type: Date, default: Date.now },
        updatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    },
    { _id: false }
);

// Unset fields use the defaults in modules/chat/chat-policy.ts
const communicationSchema = new Schema(
    {
        directMessages: { type: String, enum: ['EVERYONE', 'SHARED_UNITS', 'OFF'] },
        groupCreators: { type: String, enum: ['EVERYONE', 'LEADERS', 'ADMINS'] },
        projectChannels: { type: Boolean },
        departmentChannels: { type: Boolean },
        teamChannels: { type: Boolean },
        operatorsManageTeams: { type: Boolean },
        newMembersSeeHistory: { type: Boolean },
        maxGroupMembers: { type: Number, min: 2, max: 1000 },
        locked: { type: Boolean },
    },
    { _id: false }
);

const smtpSubSchema = new Schema(
    {
        host: { type: String, trim: true },
        port: { type: Number },
        secure: { type: Boolean, default: false },
        username: { type: String, trim: true },
        passwordEncrypted: { type: String },
    },
    { _id: false }
);

const emailSettingsSchema = new Schema(
    {
        mode: {
            type: String,
            enum: ['PLATFORM', 'COMPANY'],
            default: DEFAULT_EMAIL_SETTINGS.mode,
        },
        senderEmail: { type: String, trim: true, lowercase: true, default: null },
        senderName: { type: String, trim: true, default: null },
        replyTo: { type: String, trim: true, lowercase: true, default: null },
        isVerified: { type: Boolean, default: false },
        verifiedAt: { type: Date, default: null },
        verificationCodeHash: { type: String, default: null },
        verificationCodeExpiresAt: { type: Date, default: null },
        verificationAttempts: { type: Number, default: 0 },
        smtp: { type: smtpSubSchema, default: null },
        updatedAt: { type: Date, default: Date.now },
        updatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    },
    { _id: false }
);

const companySettingsSchema = new Schema<ICompanySettingsDocument>(
    {
        companyId: {
            type: Schema.Types.ObjectId,
            ref: 'Company',
            required: true,
            unique: true,
            index: true,
        },
        general: {
            type: generalSettingsSchema,
            default: () => ({ ...DEFAULT_GENERAL_SETTINGS }),
        },
        features: {
            type: featureFlagsSchema,
            default: () => ({ ...DEFAULT_FEATURE_FLAGS }),
        },
        attendancePolicies: {
            type: attendancePoliciesSchema,
            default: () => ({ ...DEFAULT_ATTENDANCE_POLICIES }),
        },
        securityPolicies: {
            type: securityPoliciesSchema,
            default: () => ({ ...DEFAULT_SECURITY_POLICIES }),
        },
        theme: {
            type: themeSchema,
            default: () => ({ ...DEFAULT_COMPANY_THEME }),
        },
        email: {
            type: emailSettingsSchema,
            default: () => ({ ...DEFAULT_EMAIL_SETTINGS }),
        },
        communication: { type: communicationSchema, default: undefined },
        schemaVersion: {
            type: Number,
            default: 1,
        },
        updatedBy: {
            type: Schema.Types.ObjectId,
            ref: 'User',
            default: null,
        },
    },
    {
        timestamps: true,
        toJSON: {
            virtuals: true,
            transform: (_doc, ret: any) => {
                ret.id = ret._id ? ret._id.toString() : ret.id;
                delete ret.__v;
                return ret;
            },
        },
        toObject: { virtuals: true },
    }
);

export const CompanySettings = model<ICompanySettingsDocument>('CompanySettings', companySettingsSchema);
export default CompanySettings;
