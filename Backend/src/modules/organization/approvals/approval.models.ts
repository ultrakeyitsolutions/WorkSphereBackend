/**
 * ORG 9 storage.
 *
 * OrgApprovalWorkflow           current configuration of one workflow (revision, version)
 * OrgApprovalWorkflowRevision   every saved configuration (history, restore); never changed
 * OrgApprovalRequest            one request: the operation payload (immutable after submission,
 *                               payloadHash), the workflow revision snapshot it follows, stages,
 *                               decisions and the execution claim
 * OrgApprovalEvent              the timeline (status changes, decisions, comments, escalation,
 *                               reassignment, execution); never deleted
 * OrgApprovalCounter            per-company request numbers (REQ-000001)
 */
import { Schema, model, Document, Types } from 'mongoose';
import { APPROVER_TYPES, REQUEST_STATUSES, REQUEST_TYPES, STAGE_MODES, STAGE_STRATEGIES } from './approval.types';

const approverRuleSchema = new Schema({ type: { type: String, enum: APPROVER_TYPES, required: true }, companyMemberId: { type: Schema.Types.ObjectId, ref: 'CompanyMember', default: null } }, { _id: false });

const stageSchema = new Schema({
    key: { type: String, required: true, maxlength: 40 },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    order: { type: Number, required: true, min: 1, max: 20 },
    approvers: { type: [approverRuleSchema], default: [] },
    strategy: { type: String, enum: STAGE_STRATEGIES, default: 'ANY_ONE' },
    deadlineHours: { type: Number, default: null, min: 1, max: 24 * 90 },
}, { _id: false });

const configFields = {
    name: { type: String, required: true, trim: true, maxlength: 120 },
    requestType: { type: String, enum: REQUEST_TYPES, required: true },
    departmentId: { type: Schema.Types.ObjectId, ref: 'Department', default: null },
    teamId: { type: Schema.Types.ObjectId, ref: 'Team', default: null },
    includeSubdepartments: { type: Boolean, default: true },
    enabled: { type: Boolean, default: false },
    stageMode: { type: String, enum: STAGE_MODES, default: 'SEQUENTIAL' },
    stages: { type: [stageSchema], default: [] },
    reminder: { enabled: { type: Boolean, default: true }, everyHours: { type: Number, default: 24, min: 1, max: 24 * 14 }, maxReminders: { type: Number, default: 3, min: 0, max: 20 } },
    escalation: { enabled: { type: Boolean, default: false }, afterHours: { type: Number, default: 72, min: 1, max: 24 * 60 }, to: { type: String, enum: ['COMPANY_ADMIN', 'PARENT_DEPARTMENT_HEAD'], default: 'COMPANY_ADMIN' } },
    reasons: { submit: { type: Boolean, default: false }, approve: { type: Boolean, default: false } },
    cancellation: { requesterMayWithdraw: { type: Boolean, default: true }, adminMayCancel: { type: Boolean, default: true } },
    requireForCompanyAdmins: { type: Boolean, default: false },
    expireAfterDays: { type: Number, default: null, min: 1, max: 365 },
    separateApprovers: { type: Boolean, default: true },
};

export interface IOrgApprovalWorkflow extends Document {
    companyId: Types.ObjectId;
    [key: string]: any;
}

const workflowSchema = new Schema<IOrgApprovalWorkflow>({
    companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true },
    ...configFields,
    revision: { type: Number, default: 1 },
    archived: { type: Boolean, default: false },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true, versionKey: 'version', optimisticConcurrency: true });
// Selection: enabled workflows of one request type in a company.
workflowSchema.index({ companyId: 1, requestType: 1, enabled: 1, archived: 1 }, { name: 'workflow_selection' });
workflowSchema.index({ companyId: 1, archived: 1, updatedAt: -1 }, { name: 'workflow_list' });
export const OrgApprovalWorkflow = model<IOrgApprovalWorkflow>('OrgApprovalWorkflow', workflowSchema);

const revisionSchema = new Schema({
    companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true },
    workflowId: { type: Schema.Types.ObjectId, ref: 'OrgApprovalWorkflow', required: true },
    revision: { type: Number, required: true },
    config: { type: Schema.Types.Mixed, required: true },
    change: { type: String, enum: ['CREATED', 'UPDATED', 'ENABLED', 'DISABLED', 'RESTORED', 'DUPLICATED', 'ARCHIVED'], required: true },
    restoredFrom: { type: Number, default: null },
    actorId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
}, { timestamps: { createdAt: true, updatedAt: false } });
revisionSchema.index({ companyId: 1, workflowId: 1, revision: -1 }, { unique: true, name: 'workflow_revision_unique' });
export const OrgApprovalWorkflowRevision = model('OrgApprovalWorkflowRevision', revisionSchema);

const resolvedApproverSchema = new Schema({
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    companyMemberId: { type: Schema.Types.ObjectId, ref: 'CompanyMember', default: null },
    ruleType: { type: String, enum: APPROVER_TYPES, required: true },
    actingFor: { type: new Schema({ userId: Schema.Types.ObjectId, delegationId: Schema.Types.ObjectId }, { _id: false }), default: null },
    fallback: { type: Boolean, default: false },
}, { _id: false });

const decisionSchema = new Schema({
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    decision: { type: String, enum: ['APPROVED', 'REJECTED'], required: true },
    reason: { type: String, trim: true, maxlength: 1000, default: null },
    at: { type: Date, required: true },
    actingFor: { type: new Schema({ userId: Schema.Types.ObjectId, delegationId: Schema.Types.ObjectId }, { _id: false }), default: null },
}, { _id: false });

const requestStageSchema = new Schema({
    index: { type: Number, required: true },
    key: { type: String, required: true },
    name: { type: String, required: true },
    strategy: { type: String, enum: STAGE_STRATEGIES, required: true },
    rules: { type: [approverRuleSchema], default: [] },
    status: { type: String, enum: ['WAITING', 'PENDING', 'APPROVED', 'REJECTED', 'SKIPPED'], default: 'WAITING' },
    approvers: { type: [resolvedApproverSchema], default: [] },
    decisions: { type: [decisionSchema], default: [] },
    deadlineHours: { type: Number, default: null },
    startedAt: { type: Date, default: null },
    dueAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    remindersSent: { type: Number, default: 0 },
    lastReminderAt: { type: Date, default: null },
    escalationLevel: { type: Number, default: 0 },
    escalatedAt: { type: Date, default: null },
}, { _id: false });

export interface IOrgApprovalRequest extends Document {
    companyId: Types.ObjectId;
    [key: string]: any;
}

const requestSchema = new Schema<IOrgApprovalRequest>({
    companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true },
    number: { type: String, required: true },
    requestType: { type: String, enum: REQUEST_TYPES, required: true },
    title: { type: String, required: true, trim: true, maxlength: 300 },
    status: { type: String, enum: REQUEST_STATUSES, default: 'DRAFT', required: true },
    requesterUserId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    requesterCompanyMemberId: { type: Schema.Types.ObjectId, ref: 'CompanyMember', default: null },
    /** People the operation changes (never their own approvers). */
    subjectUserIds: { type: [Schema.Types.ObjectId], default: [] },
    payload: { type: Schema.Types.Mixed, required: true },
    payloadHash: { type: String, required: true },
    summary: { type: Schema.Types.Mixed, default: null },
    units: {
        departmentIds: { type: [Schema.Types.ObjectId], default: [] },
        teamIds: { type: [Schema.Types.ObjectId], default: [] },
        sourceDepartmentId: { type: Schema.Types.ObjectId, default: null },
        destinationDepartmentId: { type: Schema.Types.ObjectId, default: null },
        sourceTeamId: { type: Schema.Types.ObjectId, default: null },
        destinationTeamId: { type: Schema.Types.ObjectId, default: null },
    },
    reason: { type: String, trim: true, maxlength: 1000, default: null },
    workflowId: { type: Schema.Types.ObjectId, ref: 'OrgApprovalWorkflow', default: null },
    workflowRevision: { type: Number, default: null },
    /** The workflow revision's configuration as it was at submission (rules never change under a request). */
    workflowSnapshot: { type: Schema.Types.Mixed, default: null },
    stages: { type: [requestStageSchema], default: [] },
    dueAt: { type: Date, default: null },
    expiresAt: { type: Date, default: null },
    execution: {
        status: { type: String, enum: ['NOT_STARTED', 'EXECUTING', 'COMPLETED', 'FAILED'], default: 'NOT_STARTED' },
        claimedAt: { type: Date, default: null },
        attempts: { type: Number, default: 0 },
        result: { type: Schema.Types.Mixed, default: null },
        error: { type: Schema.Types.Mixed, default: null },
        completedAt: { type: Date, default: null },
    },
    revision: { type: Number, default: 1 },
    previousRequestId: { type: Schema.Types.ObjectId, ref: 'OrgApprovalRequest', default: null },
    delegationId: { type: Schema.Types.ObjectId, ref: 'OrgDelegation', default: null },
    submittedAt: { type: Date, default: null },
    decidedAt: { type: Date, default: null },
    /** Notification claims (approval required per stage start, final outcome). */
    notifiedKeys: { type: [String], default: [] },
}, { timestamps: true, versionKey: 'version', optimisticConcurrency: true });
requestSchema.index({ companyId: 1, number: 1 }, { unique: true, name: 'request_number_unique' });
requestSchema.index({ companyId: 1, requesterUserId: 1, createdAt: -1 }, { name: 'my_requests' });
requestSchema.index({ companyId: 1, status: 1, createdAt: -1 }, { name: 'company_requests' });
// Pending my approval: resolved approvers of open stages.
requestSchema.index({ companyId: 1, 'stages.approvers.userId': 1, status: 1 }, { name: 'approver_requests' });
requestSchema.index({ status: 1, dueAt: 1 }, { name: 'sweep_due' });
requestSchema.index({ status: 1, 'execution.claimedAt': 1 }, { name: 'sweep_execution' });
requestSchema.index({ companyId: 1, delegationId: 1 }, { name: 'delegation_link', partialFilterExpression: { delegationId: { $type: 'objectId' } } });
// No two open requests for the same operation (duplicate submissions).
requestSchema.index({ companyId: 1, payloadHash: 1 }, { unique: true, name: 'open_payload_unique', partialFilterExpression: { status: { $in: ['PENDING_APPROVAL', 'PARTIALLY_APPROVED', 'ESCALATED', 'APPROVED', 'EXECUTING'] } } });
export const OrgApprovalRequest = model<IOrgApprovalRequest>('OrgApprovalRequest', requestSchema);

export const APPROVAL_EVENT_TYPES = [
    'CREATED', 'SUBMITTED', 'STAGE_STARTED', 'APPROVED', 'REJECTED', 'COMMENTED', 'WITHDRAWN', 'CANCELLED', 'EXPIRED', 'ESCALATED',
    'REASSIGNED', 'REMINDER_SENT', 'OVERDUE', 'STATUS_CHANGED', 'EXECUTION_STARTED', 'EXECUTED', 'EXECUTION_FAILED', 'NEEDS_REVIEW', 'RESUBMITTED',
] as const;

const eventSchema = new Schema({
    companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true },
    requestId: { type: Schema.Types.ObjectId, ref: 'OrgApprovalRequest', required: true },
    type: { type: String, enum: APPROVAL_EVENT_TYPES, required: true },
    actorId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    actingFor: { type: new Schema({ userId: Schema.Types.ObjectId, delegationId: Schema.Types.ObjectId }, { _id: false }), default: null },
    stageIndex: { type: Number, default: null },
    fromStatus: { type: String, default: null },
    toStatus: { type: String, default: null },
    decision: { type: String, default: null },
    comment: { type: String, trim: true, maxlength: 2000, default: null },
    details: { type: Schema.Types.Mixed, default: null },
}, { timestamps: { createdAt: true, updatedAt: false } });
eventSchema.index({ companyId: 1, requestId: 1, createdAt: 1 }, { name: 'request_timeline' });
// ORG 12C: company-wide recent activity (additive index).
eventSchema.index({ companyId: 1, createdAt: -1, _id: -1 }, { name: 'company_approval_events_recent' });
export const OrgApprovalEvent = model('OrgApprovalEvent', eventSchema);

const counterSchema = new Schema({ companyId: { type: Schema.Types.ObjectId, required: true, unique: true }, seq: { type: Number, default: 0 } });
export const OrgApprovalCounter = model('OrgApprovalCounter', counterSchema);
