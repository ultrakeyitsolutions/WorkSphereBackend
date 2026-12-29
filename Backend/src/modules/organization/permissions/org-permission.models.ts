/**
 * Storage of organization permission policies (ORG 5B).
 *
 * OrgPermissionPolicy   one document per target and lifecycle status:
 *                         DRAFT      at most one per target (being edited; never read by authorization)
 *                         PUBLISHED  at most one per target (the one authorization reads)
 *                         ARCHIVED   every previously published revision (history; never deleted)
 *                       Publishing archives the current PUBLISHED and turns the DRAFT into the
 *                       next revision, in one transaction. Restoring copies an ARCHIVED revision
 *                       into a new PUBLISHED revision (the archived one is kept).
 * OrgPermissionState    one per company: `revision` increments on every publish or restore, so
 *                       cached policy sets and impact previews can be recognized as stale.
 * OrgPermissionTemplate reusable, company-scoped rule sets.
 *
 * Inheritance is evaluated at decision time: nothing is copied into employees when a policy is
 * published. Individual overrides stay on CompanyMember (PR 9).
 */
import { Schema, model, Document, Types } from 'mongoose';
import {
    ORG_POSITIONS,
    ORG_PRECEDENCES,
    OrgPrecedence,
    PERMISSION_STATES,
    POLICY_STATUSES,
    POSITION_CONTEXTS,
    RESOURCE_SCOPES,
    STORED_POLICY_TARGETS,
    OrgPosition,
    PolicyStatus,
    PositionContext,
    PermissionState,
    ResourceScope,
    StoredPolicyTarget,
} from './org-permission.types';

export interface IPolicyRuleDoc {
    permission: string;
    state: PermissionState;
    scope: ResourceScope | null;
}

const ruleSchema = new Schema<IPolicyRuleDoc>(
    {
        permission: { type: String, required: true, trim: true, maxlength: 80, match: /^[A-Z][A-Z0-9_]{1,79}$/ },
        state: { type: String, enum: PERMISSION_STATES, required: true },
        scope: { type: String, enum: [...RESOURCE_SCOPES, null], default: null },
    },
    { _id: false }
);

export interface IOrgPermissionPolicy {
    companyId: Types.ObjectId;
    targetType: StoredPolicyTarget;
    /** Department / team id; null for COMPANY and COMPANY-context positions. */
    targetId: Types.ObjectId | null;
    position: OrgPosition | null;
    contextType: PositionContext | null;
    /** targetKeyOf(): unique per company and status (DRAFT, PUBLISHED). */
    targetKey: string;
    status: PolicyStatus;
    /** Published revision number of this target (1, 2, …). A draft carries the revision it will become. */
    revision: number;
    /** DRAFT only: the published revision it was based on (0 when none). */
    baseRevision: number;
    /** Edit counter of a draft (optimistic concurrency between admins). */
    draftVersion: number;
    rules: IPolicyRuleDoc[];
    createdBy: Types.ObjectId;
    updatedBy: Types.ObjectId | null;
    publishedBy: Types.ObjectId | null;
    publishedAt: Date | null;
    archivedAt: Date | null;
    changeReason: string | null;
    /** PUBLISHED from a restore: the revision restored. */
    restoredFromRevision: number | null;
    /** Company revision at publication (OrgPermissionState.revision). */
    companyRevision: number | null;
    /** Short impact summary recorded at publication. */
    impactSummary: Record<string, unknown> | null;
    createdAt?: Date;
    updatedAt?: Date;
}
export interface IOrgPermissionPolicyDocument extends IOrgPermissionPolicy, Document {}

const policySchema = new Schema<IOrgPermissionPolicyDocument>(
    {
        companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true },
        targetType: { type: String, enum: STORED_POLICY_TARGETS, required: true },
        targetId: { type: Schema.Types.ObjectId, default: null },
        position: { type: String, enum: [...ORG_POSITIONS, null], default: null },
        contextType: { type: String, enum: [...POSITION_CONTEXTS, null], default: null },
        targetKey: { type: String, required: true, maxlength: 120 },
        status: { type: String, enum: POLICY_STATUSES, required: true, default: 'DRAFT' },
        revision: { type: Number, required: true, min: 0, default: 0 },
        baseRevision: { type: Number, required: true, min: 0, default: 0 },
        draftVersion: { type: Number, required: true, min: 0, default: 0 },
        rules: { type: [ruleSchema], default: [] },
        createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
        updatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        publishedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        publishedAt: { type: Date, default: null },
        archivedAt: { type: Date, default: null },
        changeReason: { type: String, trim: true, maxlength: 500, default: null },
        restoredFromRevision: { type: Number, default: null },
        companyRevision: { type: Number, default: null },
        impactSummary: { type: Schema.Types.Mixed, default: null },
    },
    { timestamps: true }
);

policySchema.path('rules').validate((rules: IPolicyRuleDoc[]) => {
    const keys = rules.map((r) => r.permission);
    return new Set(keys).size === keys.length && rules.length <= 200;
}, 'Each permission may appear once per policy');

// One draft and one published policy per target (database-enforced; concurrent publishes conflict).
policySchema.index({ companyId: 1, targetKey: 1 }, { unique: true, partialFilterExpression: { status: 'DRAFT' }, name: 'org_policy_draft_unique' });
policySchema.index({ companyId: 1, targetKey: 1 }, { unique: true, partialFilterExpression: { status: 'PUBLISHED' }, name: 'org_policy_published_unique' });
// Resolution: every published policy of a company in one indexed read.
policySchema.index({ companyId: 1, status: 1 }, { name: 'org_policy_company_status' });
// History of one target, newest first.
policySchema.index({ companyId: 1, targetKey: 1, revision: -1 }, { name: 'org_policy_history' });

export const OrgPermissionPolicy = model<IOrgPermissionPolicyDocument>('OrgPermissionPolicy', policySchema);

export interface IOrgPermissionState {
    companyId: Types.ObjectId;
    revision: number;
    /** How levels combine (simple switches): DENY_WINS, or CLOSEST once a Company Admin turned it on. */
    precedence?: OrgPrecedence;
    lastPublishedAt: Date | null;
    lastPublishedBy: Types.ObjectId | null;
}
export interface IOrgPermissionStateDocument extends IOrgPermissionState, Document {}

const stateSchema = new Schema<IOrgPermissionStateDocument>(
    {
        companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true },
        revision: { type: Number, required: true, min: 0, default: 0 },
        precedence: { type: String, enum: ORG_PRECEDENCES, default: 'DENY_WINS' },
        lastPublishedAt: { type: Date, default: null },
        lastPublishedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    },
    { timestamps: true }
);
stateSchema.index({ companyId: 1 }, { unique: true, name: 'org_permission_state_company' });

export const OrgPermissionState = model<IOrgPermissionStateDocument>('OrgPermissionState', stateSchema);

export interface IOrgPermissionTemplate {
    companyId: Types.ObjectId;
    name: string;
    normalizedName: string;
    description: string | null;
    rules: IPolicyRuleDoc[];
    version: number;
    createdBy: Types.ObjectId;
    updatedBy: Types.ObjectId | null;
    isArchived: boolean;
    archivedAt: Date | null;
    createdAt?: Date;
    updatedAt?: Date;
}
export interface IOrgPermissionTemplateDocument extends IOrgPermissionTemplate, Document {}

const templateSchema = new Schema<IOrgPermissionTemplateDocument>(
    {
        companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true },
        name: { type: String, required: true, trim: true, minlength: 2, maxlength: 100 },
        normalizedName: { type: String, required: true },
        description: { type: String, trim: true, maxlength: 500, default: null },
        rules: { type: [ruleSchema], default: [] },
        version: { type: Number, required: true, min: 0, default: 0 },
        createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
        updatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        isArchived: { type: Boolean, required: true, default: false },
        archivedAt: { type: Date, default: null },
    },
    { timestamps: true }
);
templateSchema.index(
    { companyId: 1, normalizedName: 1 },
    { unique: true, partialFilterExpression: { isArchived: false }, name: 'org_template_name_unique' }
);
templateSchema.index({ companyId: 1, isArchived: 1, updatedAt: -1 }, { name: 'org_template_list' });

export const OrgPermissionTemplate = model<IOrgPermissionTemplateDocument>('OrgPermissionTemplate', templateSchema);
