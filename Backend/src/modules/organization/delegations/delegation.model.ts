/**
 * OrgDelegation (ORG 8B): one temporary delegation of organizational responsibilities, company
 * scoped. Kept separately from permanent leadership: DepartmentMembership, TeamMembership,
 * Team.leadId and the department head are never written by a delegation.
 *
 * Timestamps are stored in UTC; `timezone` is the company timezone at creation, for display.
 * Optimistic concurrency through `version`; every status change is a conditional update
 * (status + version), so scheduled activation / expiry run exactly once across workers.
 * OrgDelegationEvent keeps the complete history (one record per change, never deleted).
 */
import { Schema, model, Document, Types } from 'mongoose';
import { DELEGATION_SCOPES, DELEGATION_STATUSES, DELEGATION_TYPES, DelegationScope, DelegationStatus, DelegationType } from './delegation.types';

export interface IOrgDelegation {
    companyId: Types.ObjectId;
    type: DelegationType;
    status: DelegationStatus;
    sourceCompanyMemberId: Types.ObjectId;
    sourceUserId: Types.ObjectId;
    delegateCompanyMemberId: Types.ObjectId;
    delegateUserId: Types.ObjectId;
    departmentId: Types.ObjectId | null;
    teamId: Types.ObjectId | null;
    permissions: string[];
    resourceScope: DelegationScope;
    startAt: Date;
    endAt: Date;
    timezone: string;
    reason: string | null;
    leaveRequestId: Types.ObjectId | null;
    approvalRequestId: Types.ObjectId | null;
    createdBy: Types.ObjectId;
    approvedBy: Types.ObjectId | null;
    approvedAt: Date | null;
    revokedBy: Types.ObjectId | null;
    revokedAt: Date | null;
    activatedAt: Date | null;
    endedAt: Date | null;
    statusReason: string | null;
    lastValidatedAt: Date | null;
    leaveChanged: { at: Date; startDate: string; endDate: string; status: string } | null;
    /** Notification claims (each sent at most once, whatever the retries). */
    notified: { scheduled: boolean; activated: boolean; expiring: boolean; ended: boolean };
    version: number;
}

export interface IOrgDelegationDocument extends IOrgDelegation, Document {}

const delegationSchema = new Schema<IOrgDelegationDocument>(
    {
        companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true },
        type: { type: String, enum: DELEGATION_TYPES, required: true },
        status: { type: String, enum: DELEGATION_STATUSES, required: true, default: 'DRAFT' },
        sourceCompanyMemberId: { type: Schema.Types.ObjectId, ref: 'CompanyMember', required: true },
        sourceUserId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
        delegateCompanyMemberId: { type: Schema.Types.ObjectId, ref: 'CompanyMember', required: true },
        delegateUserId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
        departmentId: { type: Schema.Types.ObjectId, ref: 'Department', default: null },
        teamId: { type: Schema.Types.ObjectId, ref: 'Team', default: null },
        permissions: { type: [String], default: [] },
        resourceScope: { type: String, enum: DELEGATION_SCOPES, required: true, default: 'DEPARTMENT' },
        startAt: { type: Date, required: true },
        endAt: { type: Date, required: true },
        timezone: { type: String, required: true, default: 'UTC', maxlength: 80 },
        reason: { type: String, trim: true, maxlength: 500, default: null },
        leaveRequestId: { type: Schema.Types.ObjectId, ref: 'LeaveRequest', default: null },
        approvalRequestId: { type: Schema.Types.ObjectId, ref: 'OrgApprovalRequest', default: null },
        createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
        approvedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        approvedAt: { type: Date, default: null },
        revokedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        revokedAt: { type: Date, default: null },
        activatedAt: { type: Date, default: null },
        endedAt: { type: Date, default: null },
        statusReason: { type: String, trim: true, maxlength: 500, default: null },
        lastValidatedAt: { type: Date, default: null },
        leaveChanged: {
            type: new Schema({ at: Date, startDate: String, endDate: String, status: String }, { _id: false }),
            default: null,
        },
        notified: {
            scheduled: { type: Boolean, default: false },
            activated: { type: Boolean, default: false },
            expiring: { type: Boolean, default: false },
            ended: { type: Boolean, default: false },
        },
    },
    { timestamps: true, versionKey: 'version', optimisticConcurrency: true }
);

delegationSchema.path('endAt').validate(function (this: any, endAt: Date) {
    return !this.startAt || endAt.getTime() > this.startAt.getTime();
}, 'A delegation must end after it starts');

// Authorization: the delegate's delegations in force (one indexed query per request).
delegationSchema.index({ companyId: 1, delegateCompanyMemberId: 1, status: 1, endAt: 1 }, { name: 'delegate_in_force' });
// Source holder's delegations (my delegations, circular checks).
delegationSchema.index({ companyId: 1, sourceCompanyMemberId: 1, status: 1, endAt: 1 }, { name: 'source_delegations' });
// Conflicts per unit.
delegationSchema.index({ companyId: 1, departmentId: 1, type: 1, status: 1 }, { name: 'department_conflicts' });
delegationSchema.index({ companyId: 1, teamId: 1, type: 1, status: 1 }, { name: 'team_conflicts' });
// Dashboard and lists.
delegationSchema.index({ companyId: 1, status: 1, startAt: -1 }, { name: 'company_status' });
// Scheduler sweeps across companies (activation, expiry).
delegationSchema.index({ status: 1, startAt: 1 }, { name: 'sweep_start' });
delegationSchema.index({ status: 1, endAt: 1 }, { name: 'sweep_end' });
// Leave integration.
delegationSchema.index({ companyId: 1, leaveRequestId: 1 }, { name: 'leave_link', partialFilterExpression: { leaveRequestId: { $type: 'objectId' } } });

export const OrgDelegation = model<IOrgDelegationDocument>('OrgDelegation', delegationSchema);

export const DELEGATION_EVENT_ACTIONS = [
    'CREATED', 'DRAFT_SAVED', 'SUBMITTED', 'APPROVED', 'REJECTED', 'SCHEDULED', 'ACTIVATED', 'EXTENDED', 'REVOKED', 'CANCELLED',
    'EXPIRED', 'SUSPENDED', 'RESUMED', 'LEAVE_CHANGED', 'UPDATED',
] as const;
export type DelegationEventAction = (typeof DELEGATION_EVENT_ACTIONS)[number];

export interface IOrgDelegationEvent {
    companyId: Types.ObjectId;
    delegationId: Types.ObjectId;
    action: DelegationEventAction;
    fromStatus: string | null;
    toStatus: string | null;
    /** null: the system (scheduler, leave synchronization). */
    actorId: Types.ObjectId | null;
    reason: string | null;
    details: Record<string, unknown> | null;
    createdAt?: Date;
}

const eventSchema = new Schema<IOrgDelegationEvent & Document>(
    {
        companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true },
        delegationId: { type: Schema.Types.ObjectId, ref: 'OrgDelegation', required: true },
        action: { type: String, enum: DELEGATION_EVENT_ACTIONS, required: true },
        fromStatus: { type: String, default: null },
        toStatus: { type: String, default: null },
        actorId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        reason: { type: String, trim: true, maxlength: 500, default: null },
        details: { type: Schema.Types.Mixed, default: null },
    },
    { timestamps: { createdAt: true, updatedAt: false } }
);
eventSchema.index({ companyId: 1, delegationId: 1, createdAt: -1 }, { name: 'delegation_history' });
// ORG 12C: company-wide recent activity (additive index).
eventSchema.index({ companyId: 1, createdAt: -1, _id: -1 }, { name: 'company_delegation_events_recent' });

export const OrgDelegationEvent = model<IOrgDelegationEvent & Document>('OrgDelegationEvent', eventSchema);
export default OrgDelegation;
