/**
 * Department migration planning (ORG 1I). Moves teams from the legacy reference
 * (Team.departmentId → Designation) to the dedicated link (Team.organizationDepartmentId →
 * Department), ONLY through an explicit mapping supplied by a person:
 *
 *   { "companyId": "...", "mappings": [ { "legacyDesignationId": "...", "departmentId": "..." } ] }
 *
 * Nothing is inferred. A designation is never treated as a department because of its name, and
 * employees are not given departments from their designation. Ambiguous cases are reported for
 * review instead of being changed.
 *
 *   plan     (dry run, the default) what would happen to every team of the company
 *   apply    links the teams the plan marks LINK, in batches, recording every change
 *            (run + change records: the audit trail). Idempotent: a team already linked to the
 *            mapped department is skipped; a run can be resumed from its cursor.
 *   rollback plan   the changes of a run that can be undone (prepared, not executed here)
 *
 * The legacy fields (departmentId, departmentName) are never modified, so every existing screen,
 * filter and manager assignment keeps working during and after the migration.
 * Test only against isolated synthetic databases.
 */
import { createHash, randomUUID } from 'crypto';
import { Schema, Types, model } from 'mongoose';
import { Team } from '../teams/team.model';
import { Designation } from '../companyadmin/invitations/designation/designation.model';
import { ManagerAssignment } from '../manager/models/manager-assignment.model';
import { Department } from './department.model';
import { isObjectId } from './department-validation.service';

const toOid = (id: unknown) => new Types.ObjectId(String(id));
const ID = (v: unknown) => (v ? String(v) : null);

// ── Audit trail ─────────────────────────────────────────────────────────────────

const runSchema = new Schema(
    {
        runId: { type: String, required: true, unique: true },
        companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true, index: true },
        kind: { type: String, enum: ['TEAM_DEPARTMENT_LINK'], required: true },
        mappingHash: { type: String, required: true },
        status: { type: String, enum: ['IN_PROGRESS', 'COMPLETED', 'FAILED'], required: true },
        cursor: { type: Schema.Types.ObjectId, default: null },
        counts: { linked: { type: Number, default: 0 }, skipped: { type: Number, default: 0 }, review: { type: Number, default: 0 }, conflicts: { type: Number, default: 0 } },
        startedBy: { type: String, required: true },
        startedAt: { type: Date, required: true },
        finishedAt: { type: Date, default: null },
        failure: { type: String, default: null },
    },
    { timestamps: true }
);
export const OrganizationMigrationRun = model('OrganizationMigrationRun', runSchema);

const changeSchema = new Schema(
    {
        runId: { type: String, required: true },
        companyId: { type: Schema.Types.ObjectId, required: true },
        entityType: { type: String, enum: ['TEAM'], required: true },
        entityId: { type: Schema.Types.ObjectId, required: true },
        field: { type: String, required: true },
        before: { type: Schema.Types.ObjectId, default: null },
        after: { type: Schema.Types.ObjectId, default: null },
        appliedAt: { type: Date, required: true },
    },
    { timestamps: false }
);
changeSchema.index({ runId: 1, entityId: 1 }, { unique: true });
export const OrganizationMigrationChange = model('OrganizationMigrationChange', changeSchema);

// ── Plan ────────────────────────────────────────────────────────────────────────

export interface DepartmentMapping { legacyDesignationId: string; departmentId: string }
export interface MappingFile { companyId: string; mappings: DepartmentMapping[] }

export type TeamPlanAction = 'LINK' | 'SKIP' | 'REVIEW' | 'CONFLICT';
export type TeamPlanReason =
    | 'MAPPED'
    | 'ALREADY_LINKED'
    | 'UNMAPPED_LEGACY_REFERENCE'
    | 'NAME_ONLY'
    | 'NO_DEPARTMENT_REFERENCE'
    | 'LINKED_TO_OTHER_DEPARTMENT'
    | 'TARGET_INVALID'
    | 'MAPPING_INVALID';

export interface TeamPlanItem { teamId: string; action: TeamPlanAction; reason: TeamPlanReason; legacyDesignationId: string | null; departmentId: string | null }

export interface MigrationPlan {
    companyId: string;
    mappingHash: string;
    dryRun: true;
    mappingIssues: Array<{ legacyDesignationId: string; issue: 'NOT_IN_COMPANY' | 'DUPLICATE_WITH_DIFFERENT_TARGET' | 'TARGET_NOT_IN_COMPANY' | 'TARGET_ARCHIVED' | 'INVALID_ID' }>;
    teams: TeamPlanItem[];
    counts: Record<TeamPlanAction, number>;
    /** Manager assignments that use a legacy department id: not migrated in ORG 1 (no target field yet). */
    managerAssignmentsForReview: number;
}

export function mappingHash(file: MappingFile): string {
    const sorted = [...file.mappings].map((m) => `${m.legacyDesignationId}>${m.departmentId}`).sort();
    return createHash('sha256').update(`${file.companyId}|${sorted.join(',')}`).digest('hex').slice(0, 16);
}

/** Validates the mapping against the company's records: a mapping entry that is wrong maps nothing. */
async function resolveMapping(file: MappingFile) {
    const companyId = file.companyId;
    const issues: MigrationPlan['mappingIssues'] = [];
    const targets = new Map<string, string>();
    const conflicting = new Set<string>();
    for (const m of file.mappings) {
        if (!isObjectId(m.legacyDesignationId) || !isObjectId(m.departmentId)) {
            issues.push({ legacyDesignationId: String(m.legacyDesignationId), issue: 'INVALID_ID' });
            continue;
        }
        const existing = targets.get(m.legacyDesignationId);
        if (existing && existing !== m.departmentId) conflicting.add(m.legacyDesignationId);
        targets.set(m.legacyDesignationId, m.departmentId);
    }
    for (const id of conflicting) {
        issues.push({ legacyDesignationId: id, issue: 'DUPLICATE_WITH_DIFFERENT_TARGET' });
        targets.delete(id);
    }
    const [designations, departments] = await Promise.all([
        Designation.find({ _id: { $in: [...targets.keys()].map(toOid) } }).select('companyId').lean(),
        Department.find({ _id: { $in: [...new Set(targets.values())].map(toOid) } }).select('companyId status').lean(),
    ]);
    const designationCompany = new Map(designations.map((d: any) => [String(d._id), String(d.companyId)]));
    const department = new Map(departments.map((d: any) => [String(d._id), d]));
    for (const [legacy, target] of [...targets.entries()]) {
        const dep: any = department.get(target);
        let issue: MigrationPlan['mappingIssues'][number]['issue'] | null = null;
        if (designationCompany.get(legacy) !== companyId) issue = 'NOT_IN_COMPANY';
        else if (!dep || String(dep.companyId) !== companyId) issue = 'TARGET_NOT_IN_COMPANY';
        else if (dep.status === 'ARCHIVED') issue = 'TARGET_ARCHIVED';
        if (issue) { issues.push({ legacyDesignationId: legacy, issue }); targets.delete(legacy); }
    }
    return { targets, issues, invalidLegacy: new Set(issues.map((i) => i.legacyDesignationId)) };
}

const decideTeam = (team: any, targets: Map<string, string>, invalidLegacy: Set<string>): TeamPlanItem => {
    const legacy = ID(team.departmentId);
    const linked = ID(team.organizationDepartmentId);
    const item = (action: TeamPlanAction, reason: TeamPlanReason, departmentId: string | null): TeamPlanItem =>
        ({ teamId: String(team._id), action, reason, legacyDesignationId: legacy, departmentId });
    if (!legacy) {
        if (linked) return item('SKIP', 'ALREADY_LINKED', linked);
        return team.departmentName ? item('REVIEW', 'NAME_ONLY', null) : item('SKIP', 'NO_DEPARTMENT_REFERENCE', null);
    }
    if (invalidLegacy.has(legacy)) return item('CONFLICT', 'MAPPING_INVALID', null);
    const target = targets.get(legacy);
    if (!target) return linked ? item('SKIP', 'ALREADY_LINKED', linked) : item('REVIEW', 'UNMAPPED_LEGACY_REFERENCE', null);
    if (linked === target) return item('SKIP', 'ALREADY_LINKED', linked);
    if (linked) return item('CONFLICT', 'LINKED_TO_OTHER_DEPARTMENT', linked);
    return item('LINK', 'MAPPED', target);
};

/** Dry run: what would happen to every live team of the company. Writes nothing. */
export async function planTeamDepartmentMigration(file: MappingFile): Promise<MigrationPlan> {
    if (!isObjectId(file.companyId)) throw new Error('companyId must be an id');
    const { targets, issues, invalidLegacy } = await resolveMapping(file);
    const teams = await Team.find({ companyId: toOid(file.companyId), isArchived: { $ne: true } })
        .select('_id departmentId departmentName organizationDepartmentId').sort({ _id: 1 }).lean();
    const items = teams.map((t) => decideTeam(t, targets, invalidLegacy));
    const counts: Record<TeamPlanAction, number> = { LINK: 0, SKIP: 0, REVIEW: 0, CONFLICT: 0 };
    for (const i of items) counts[i.action]++;
    const managerAssignmentsForReview = await ManagerAssignment.countDocuments({ companyId: toOid(file.companyId), isActive: true, departmentId: { $ne: null } });
    return { companyId: file.companyId, mappingHash: mappingHash(file), dryRun: true, mappingIssues: issues, teams: items, counts, managerAssignmentsForReview };
}

// ── Apply (isolated databases only) ─────────────────────────────────────────────

export interface ApplyOptions { actor: string; batchSize?: number; runId?: string; /** Tests: stop after this many batches (simulates an interruption). */ maxBatches?: number }

/**
 * Links the teams the plan marks LINK. Resumable: pass the runId of an IN_PROGRESS run with the
 * same mapping and it continues after its cursor. Each write is conditional on the team still
 * being unlinked, so running twice never changes anything the second time.
 */
export async function applyTeamDepartmentMigration(file: MappingFile, options: ApplyOptions) {
    const hash = mappingHash(file);
    const batchSize = Math.min(Math.max(options.batchSize ?? 200, 1), 1000);
    let run: any = options.runId ? await OrganizationMigrationRun.findOne({ runId: options.runId }) : null;
    if (run && (run.mappingHash !== hash || String(run.companyId) !== file.companyId)) throw new Error('This run used a different mapping or company');
    if (run && run.status === 'COMPLETED') return { runId: run.runId, status: run.status, counts: run.counts, resumed: false };
    const resumed = Boolean(run);
    if (!run) {
        run = await OrganizationMigrationRun.create({
            runId: options.runId ?? randomUUID(), companyId: toOid(file.companyId), kind: 'TEAM_DEPARTMENT_LINK', mappingHash: hash,
            status: 'IN_PROGRESS', startedBy: String(options.actor).slice(0, 64), startedAt: new Date(),
        });
    }
    const { targets, invalidLegacy } = await resolveMapping(file);
    let batches = 0;
    try {
        for (;;) {
            if (options.maxBatches !== undefined && batches >= options.maxBatches) break;
            const filter: Record<string, unknown> = { companyId: toOid(file.companyId), isArchived: { $ne: true } };
            if (run.cursor) filter._id = { $gt: run.cursor };
            const teams = await Team.find(filter).select('_id departmentId departmentName organizationDepartmentId').sort({ _id: 1 }).limit(batchSize).lean();
            if (teams.length === 0) {
                run.status = 'COMPLETED';
                run.finishedAt = new Date();
                await run.save();
                break;
            }
            for (const team of teams) {
                const decision = decideTeam(team, targets, invalidLegacy);
                if (decision.action === 'LINK') {
                    const result = await Team.updateOne(
                        { _id: team._id, companyId: toOid(file.companyId), $or: [{ organizationDepartmentId: { $exists: false } }, { organizationDepartmentId: null }] },
                        { $set: { organizationDepartmentId: toOid(decision.departmentId) } }
                    );
                    if (result.modifiedCount === 1) {
                        await OrganizationMigrationChange.updateOne(
                            { runId: run.runId, entityId: team._id },
                            { $setOnInsert: { companyId: toOid(file.companyId), entityType: 'TEAM', field: 'organizationDepartmentId', before: null, after: toOid(decision.departmentId), appliedAt: new Date() } },
                            { upsert: true }
                        );
                        run.counts.linked++;
                    } else {
                        run.counts.skipped++;
                    }
                } else if (decision.action === 'SKIP') run.counts.skipped++;
                else if (decision.action === 'REVIEW') run.counts.review++;
                else run.counts.conflicts++;
            }
            run.cursor = teams[teams.length - 1]._id;
            await run.save();
            batches++;
        }
    } catch (error: any) {
        run.status = 'FAILED';
        run.failure = String(error?.name || 'Error').slice(0, 64);
        await run.save();
        throw error;
    }
    return { runId: run.runId, status: run.status, counts: run.counts, resumed };
}

/**
 * Rollback preparation: the changes of a run, and whether each can still be undone (the team
 * still has the value the run set). Executes nothing.
 */
export async function prepareRollback(runId: string) {
    const changes = await OrganizationMigrationChange.find({ runId }).lean();
    const teams = await Team.find({ _id: { $in: changes.map((c: any) => c.entityId) } }).select('organizationDepartmentId').lean();
    const current = new Map(teams.map((t: any) => [String(t._id), ID(t.organizationDepartmentId)]));
    const items = changes.map((c: any) => {
        const now = current.get(String(c.entityId)) ?? null;
        return { entityType: c.entityType, entityId: String(c.entityId), field: c.field, restoreTo: ID(c.before), currentValue: now, revertible: now === ID(c.after) };
    });
    return { runId, total: items.length, revertible: items.filter((i) => i.revertible).length, changedSince: items.filter((i) => !i.revertible).length, items };
}
