/**
 * Department (ORG 1B): a company-scoped organizational business unit, optionally under a parent
 * department (a subdepartment). Separate from Designation (job titles), CompanyRole (access role),
 * manager identity, Team and organizational positions (DepartmentMembership).
 *
 * - Belongs to exactly one company; every query is scoped by companyId.
 * - `code` is unique per company when present (other companies may use the same code). Codes are
 *   identifiers and stay reserved after archival, so historical references keep their meaning.
 * - Names are compared on `normalizedName` (case, spacing and Unicode width ignored); uniqueness
 *   among live siblings is checked by DepartmentValidationService, so an archived name can return.
 * - Parent links are validated by DepartmentValidationService (same company, no self-parent, no cycle).
 * - Archival is a soft delete (status ARCHIVED, archivedAt/archivedBy); documents are never removed.
 * - Optimistic concurrency: `version` is the version key and every save checks it.
 * - People are never stored here: memberships live in DepartmentMembership.
 */
import { Schema, model, Document } from 'mongoose';
import { DEPARTMENT_STATUSES, IDepartment } from './department.types';

/** The live-name key (ORG 2): unique per company among live departments; null when archived. */
export const departmentNameKey = (parentId: unknown, normalizedName: string, status: string): string | null =>
    status === 'ARCHIVED' ? null : `${parentId ? String(parentId) : 'root'}|${normalizedName}`;

export interface IDepartmentDocument extends IDepartment, Document {}

const departmentSchema = new Schema<IDepartmentDocument>(
    {
        companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true },
        name: { type: String, required: true, trim: true, minlength: 2, maxlength: 100 },
        normalizedName: { type: String, required: true },
        code: { type: String, trim: true, uppercase: true, maxlength: 20, default: null },
        normalizedCode: { type: String, default: null },
        description: { type: String, trim: true, maxlength: 1000, default: null },
        parentDepartmentId: { type: Schema.Types.ObjectId, ref: 'Department', default: null },
        icon: { type: String, trim: true, maxlength: 40, default: null },
        color: { type: String, trim: true, maxlength: 7, default: null },
        status: { type: String, enum: DEPARTMENT_STATUSES, default: 'ACTIVE', required: true },
        sortOrder: { type: Number, default: 0, min: 0 },
        createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
        updatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        archivedAt: { type: Date, default: null },
        archivedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        // ORG 2: `<parentId|root>|<normalizedName>` while the department is live (ACTIVE or
        // INACTIVE), null once archived. The unique index below makes duplicate sibling names
        // impossible even for concurrent requests; an archived name can be reused.
        nameKey: { type: String, default: null },
        deactivatedAt: { type: Date, default: null },
        deactivatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        // ORG 3: incremented by every leadership change; leadership requests carry the value they saw.
        leadershipVersion: { type: Number, default: 0, min: 0 },
        // ORG 7A: incremented by every membership change of the department (join, end, suspend,
        // reactivate, primary flag, position). Previews carry it; a moved value means stale.
        // Separate from `version` so membership changes never conflict with edits of the details.
        membershipVersion: { type: Number, default: 0, min: 0 },
    },
    { timestamps: true, versionKey: 'version', optimisticConcurrency: true }
);

departmentSchema.path('parentDepartmentId').validate(function (this: any, parentId: unknown) {
    return !parentId || !this._id || String(parentId) !== String(this._id);
}, 'A department cannot be its own parent');

departmentSchema.path('color').validate((value: string | null) => !value || /^#(?:[0-9a-fA-F]{3}){1,2}$/.test(value), 'Color must be a hex value such as #1E90FF');
departmentSchema.path('icon').validate((value: string | null) => !value || /^[a-z0-9-]{1,40}$/.test(value), 'Icon must be a short icon key');

// Codes are unique per company (archived ones included: they stay reserved).
departmentSchema.index(
    { companyId: 1, normalizedCode: 1 },
    { unique: true, partialFilterExpression: { normalizedCode: { $type: 'string' } }, name: 'company_code_unique' }
);
// List, search and option queries (company, status, ordering).
departmentSchema.index({ companyId: 1, status: 1, sortOrder: 1, normalizedName: 1 }, { name: 'company_status_order' });
// ORG 2: no two live departments with the same name under the same parent (database-enforced).
departmentSchema.index(
    { companyId: 1, nameKey: 1 },
    { unique: true, partialFilterExpression: { nameKey: { $type: 'string' } }, name: 'company_live_name_unique' }
);
// Children of a department and name checks among siblings.
departmentSchema.index({ companyId: 1, parentDepartmentId: 1, normalizedName: 1 }, { name: 'company_parent_name' });

export const Department = model<IDepartmentDocument>('Department', departmentSchema);
export default Department;
