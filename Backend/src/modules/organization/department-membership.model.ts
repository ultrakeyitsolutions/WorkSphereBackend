/**
 * DepartmentMembership (ORG 1C): one company member in one department, with an organizational
 * position. Many-to-many between CompanyMember and Department.
 *
 * - Refers to the CompanyMember (`companyMemberId`), never to the account alone: a person's
 *   department is company-specific, like their membership.
 * - At most one ACTIVE membership per member and department, and at most one ACTIVE primary
 *   membership per member (partial unique indexes). Secondary memberships are possible.
 * - Ending a membership sets status ENDED and endDate; it is never deleted (history).
 * - `organizationalPosition` is a code (HEAD, ASSISTANT_HEAD, MEMBER today), so company-defined
 *   positions can be added later without changing the storage. A position grants nothing.
 * - Optimistic concurrency through `version`.
 * - ORG 3: the membership is the single source of a person's leadership position in a
 *   department. `positionAssignedAt/By/Reason` describe the current position; every change is
 *   recorded in DepartmentHistory (leadership actions), which keeps previous leaders. At most one
 *   active HEAD per department (active_department_head_unique); one membership per member and
 *   department means nobody can be HEAD and ASSISTANT_HEAD of the same department at once.
 * - ORG 7B: status SUSPENDED (membership kept, gives nothing). The partial unique indexes cover
 *   ACTIVE only (changing them needs a migration); OrgMembershipService also refuses a new or
 *   reactivated membership while a SUSPENDED one exists for the same department, and a primary
 *   while another ACTIVE primary exists. organization-preflight reports existing conflicts.
 */
import { Schema, model, Document } from 'mongoose';
import { DEPARTMENT_ASSIGNMENT_KINDS, DEPARTMENT_MEMBERSHIP_STATUSES, IDepartmentMembership } from './department.types';

export interface IDepartmentMembershipDocument extends IDepartmentMembership, Document {}

const departmentMembershipSchema = new Schema<IDepartmentMembershipDocument>(
    {
        companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true },
        departmentId: { type: Schema.Types.ObjectId, ref: 'Department', required: true },
        companyMemberId: { type: Schema.Types.ObjectId, ref: 'CompanyMember', required: true },
        organizationalPosition: { type: String, required: true, trim: true, uppercase: true, maxlength: 40, match: /^[A-Z][A-Z0-9_]{1,39}$/ },
        isPrimary: { type: Boolean, default: false, required: true },
        status: { type: String, enum: DEPARTMENT_MEMBERSHIP_STATUSES, default: 'ACTIVE', required: true },
        assignmentKind: { type: String, enum: DEPARTMENT_ASSIGNMENT_KINDS, default: 'PERMANENT', required: true },
        startDate: { type: Date, required: true, default: () => new Date() },
        endDate: { type: Date, default: null },
        assignedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
        updatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        endedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        endReason: { type: String, trim: true, maxlength: 200, default: null },
        positionAssignedAt: { type: Date, default: null },
        positionAssignedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        positionReason: { type: String, trim: true, maxlength: 500, default: null },
        // ORG 7B: lifecycle (additive fields; existing records read as never suspended).
        suspendedAt: { type: Date, default: null },
        suspendedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        changeReason: { type: String, trim: true, maxlength: 500, default: null },
    },
    { timestamps: true, versionKey: 'version', optimisticConcurrency: true }
);

departmentMembershipSchema.path('endDate').validate(function (this: any, endDate: Date | null) {
    return !endDate || !this.startDate || endDate.getTime() >= this.startDate.getTime();
}, 'A membership cannot end before it starts');

// No two active memberships of one member in one department.
departmentMembershipSchema.index(
    { companyId: 1, companyMemberId: 1, departmentId: 1 },
    { unique: true, partialFilterExpression: { status: 'ACTIVE' }, name: 'active_member_department_unique' }
);
// At most one active primary department per member.
departmentMembershipSchema.index(
    { companyId: 1, companyMemberId: 1 },
    { unique: true, partialFilterExpression: { status: 'ACTIVE', isPrimary: true }, name: 'active_primary_unique' }
);
// ORG 3: one active head per department, enforced by the database (concurrent assignments).
departmentMembershipSchema.index(
    { companyId: 1, departmentId: 1 },
    { unique: true, partialFilterExpression: { status: 'ACTIVE', organizationalPosition: 'HEAD' }, name: 'active_department_head_unique' }
);
// ORG 7F: department members lists filtered by status and primary flag.
departmentMembershipSchema.index({ companyId: 1, departmentId: 1, status: 1, isPrimary: 1 }, { name: 'department_members_primary' });
// A member's memberships (current and history).
departmentMembershipSchema.index({ companyId: 1, companyMemberId: 1, status: 1, startDate: -1 }, { name: 'member_history' });
// Members of a department and aggregate counts.
departmentMembershipSchema.index({ companyId: 1, departmentId: 1, status: 1, organizationalPosition: 1 }, { name: 'department_members' });

export const DepartmentMembership = model<IDepartmentMembershipDocument>('DepartmentMembership', departmentMembershipSchema);
export default DepartmentMembership;
