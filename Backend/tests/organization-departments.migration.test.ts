/**
 * ORG 1I: organization preflight (read-only) and department migration planning, against an
 * isolated in-memory MongoDB with synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose, { Types } from 'mongoose';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

describe('ORG 1 preflight and migration planning', () => {
    let f: AccessFixture;
    let migration: typeof import('../src/modules/organization/department-migration');
    let preflight: typeof import('../src/modules/organization/organization-preflight');
    let Team: any;
    const oid = (id: string) => new Types.ObjectId(id);
    const ids: Record<string, string> = {};
    let adminId = '';

    beforeAll(async () => {
        process.env.ACCESS_RULES_ENFORCED = '';
        process.env.ACCESS_RULES_SHADOW = '';
        f = await createAccessFixture();
        migration = await import('../src/modules/organization/department-migration');
        preflight = await import('../src/modules/organization/organization-preflight');
        ({ Team } = await import('../src/modules/teams/team.model'));
        const { Department } = await import('../src/modules/organization/department.model');
        const { DepartmentMembership } = await import('../src/modules/organization/department-membership.model');
        await Promise.all([Department.createIndexes(), DepartmentMembership.createIndexes(), migration.OrganizationMigrationChange.createIndexes(), migration.OrganizationMigrationRun.createIndexes()]);
        const { DepartmentService } = await import('../src/modules/organization/department.service');
        const { Designation } = await import('../src/modules/companyadmin/invitations/designation/designation.model');
        const { ManagerAssignment } = await import('../src/modules/manager/models/manager-assignment.model');
        adminId = f.actors.admin.userId;
        const A = f.companyA._id;
        const B = f.companyB._id;
        const by = oid(adminId);

        const des = async (key: string, name: string, company = A) => { ids[key] = String((await Designation.create({ companyId: company, name, createdBy: by }))._id); };
        await des('dev', 'Developer');
        await des('devDup', ' developer ');
        await des('hr', 'HR Executive');
        await des('unmapped', 'Analyst');
        await des('foreign', 'Developer', B);
        ids.engineering = String((await DepartmentService.createInternal(String(A), adminId, { name: 'Engineering', code: 'ENG' }))._id);
        ids.people = String((await DepartmentService.createInternal(String(A), adminId, { name: 'People', code: 'PPL' }))._id);
        ids.archived = String((await DepartmentService.createInternal(String(A), adminId, { name: 'Old', code: 'OLD', status: 'ARCHIVED' }))._id);
        ids.bDept = String((await DepartmentService.createInternal(String(B), adminId, { name: 'B Eng', code: 'BENG' }))._id);

        const team = async (key: string, extra: Record<string, unknown>) => {
            ids[key] = String((await Team.create({ companyId: A, name: `Team ${key}`, memberIds: [], projectIds: [], createdBy: by, ...extra }))._id);
        };
        // Ten mapped teams so batches and resumption have something to do.
        for (let i = 0; i < 10; i++) await team(`dev${i}`, { departmentId: oid(ids.dev) });
        await team('hrTeam', { departmentId: oid(ids.hr) });
        await team('unmappedTeam', { departmentId: oid(ids.unmapped) });
        await team('nameOnly', { departmentName: 'Sales' });
        await team('plain', {});
        await team('foreignRef', { departmentId: oid(ids.foreign) });
        await team('missingRef', { departmentId: new Types.ObjectId() });
        await team('linkedElsewhere', { departmentId: oid(ids.hr), organizationDepartmentId: oid(ids.engineering) });
        await ManagerAssignment.create({ companyId: A, managerId: oid(f.actors.invitedManager.userId), assignmentType: 'DEPARTMENT', departmentId: oid(ids.dev), assignedBy: by, permissions: [] } as any);
        await ManagerAssignment.create({ companyId: A, managerId: oid(f.actors.invitedManager.userId), assignmentType: 'DEPARTMENT', departmentId: oid(ids.foreign), assignedBy: by, permissions: [] } as any);
    }, DATABASE_START_TIMEOUT_MS);

    afterAll(async () => { await f?.stop(); }, 60_000);

    const mapping = () => ({
        companyId: f.companyId,
        mappings: [
            { legacyDesignationId: ids.dev, departmentId: ids.engineering },
            { legacyDesignationId: ids.hr, departmentId: ids.people },
            { legacyDesignationId: ids.foreign, departmentId: ids.engineering }, // another company's designation
            { legacyDesignationId: ids.devDup, departmentId: ids.archived }, // archived target
        ],
    });

    describe('preflight', () => {
        it('is read-only and reports counts, ids and conflicts without personal data', async () => {
            const db = mongoose.connection.db!;
            const before = await Promise.all(['teams', 'departments', 'designations', 'managerassignments'].map((c) => db.collection(c).countDocuments()));
            const snapshot = JSON.stringify(await db.collection('teams').find({}).sort({ _id: 1 }).toArray());
            const report = await preflight.runOrganizationPreflight(db as any, { companyId: f.companyId });
            const after = await Promise.all(['teams', 'departments', 'designations', 'managerassignments'].map((c) => db.collection(c).countDocuments()));
            expect(after).toEqual(before);
            expect(JSON.stringify(await db.collection('teams').find({}).sort({ _id: 1 }).toArray())).toBe(snapshot);

            expect(report.readOnly).toBe(true);
            const a = report.companies[0];
            expect(a.teams.withLegacyDepartmentId.count).toBe(15);
            expect(a.teams.withLegacyDepartmentNameOnly.count).toBe(1);
            expect(a.teams.legacyReferenceOtherCompany.sampleIds).toEqual([ids.foreignRef]);
            expect(a.teams.legacyReferenceMissing.sampleIds).toEqual([ids.missingRef]);
            expect(a.teams.linkedToDepartment.count).toBe(1);
            expect(a.managerAssignments.activeDepartmentAssignments.count).toBe(2);
            expect(a.managerAssignments.referenceOtherCompany.count).toBe(1);
            expect(a.designations.duplicateNameGroupCount).toBe(1);
            expect(a.designations.duplicateNameGroups[0].sort()).toEqual([ids.dev, ids.devDup].sort());
            expect(a.members.withoutDepartmentMembership.count).toBe(a.members.active);
            expect(a.mappingRequired.find((m) => m.legacyDesignationId === ids.dev)).toMatchObject({ teams: 10, managerAssignments: 1, resolvable: true });
            expect(a.mappingRequired.find((m) => m.legacyDesignationId === ids.foreign)).toMatchObject({ resolvable: false });
            expect(a.conflicts).toEqual(expect.arrayContaining(['TEAM_LEGACY_DEPARTMENT_OTHER_COMPANY', 'TEAM_LEGACY_DEPARTMENT_MISSING', 'ASSIGNMENT_DEPARTMENT_OTHER_COMPANY', 'DUPLICATE_DESIGNATION_NAMES', 'LEGACY_DEPARTMENT_REFERENCES_NEED_MAPPING']));
            expect(JSON.stringify(report)).not.toMatch(/@access\.example|Developer|HR Executive|Sales/);
            expect(preflight.formatOrganizationPreflight(report)).toContain('read-only');
        });
        it('with --samples=0 lists counts only', async () => {
            const report = await preflight.runOrganizationPreflight(mongoose.connection.db as any, { companyId: f.companyId, sampleSize: 0 });
            const a = report.companies[0];
            expect(a.teams.withLegacyDepartmentId).toEqual({ count: 15, sampleIds: [] });
            expect(a.mappingRequired).toEqual([]);
            expect(a.mappingRequiredCount).toBeGreaterThan(0);
            expect(report.totals.legacyReferencesNeedingMapping).toBe(a.mappingRequiredCount);
        });
    });

    describe('migration plan', () => {
        it('is a dry run by default and changes nothing', async () => {
            const before = JSON.stringify(await Team.find({ companyId: f.companyA._id }).sort({ _id: 1 }).lean());
            const plan = await migration.planTeamDepartmentMigration(mapping());
            expect(JSON.stringify(await Team.find({ companyId: f.companyA._id }).sort({ _id: 1 }).lean())).toBe(before);
            expect(plan.dryRun).toBe(true);
            const by = (teamKey: string) => plan.teams.find((t) => t.teamId === ids[teamKey])!;
            expect(by('dev0')).toMatchObject({ action: 'LINK', departmentId: ids.engineering });
            expect(by('hrTeam')).toMatchObject({ action: 'LINK', departmentId: ids.people });
            expect(by('unmappedTeam')).toMatchObject({ action: 'REVIEW', reason: 'UNMAPPED_LEGACY_REFERENCE' });
            expect(by('nameOnly')).toMatchObject({ action: 'REVIEW', reason: 'NAME_ONLY' });
            expect(by('plain')).toMatchObject({ action: 'SKIP', reason: 'NO_DEPARTMENT_REFERENCE' });
            expect(by('foreignRef')).toMatchObject({ action: 'CONFLICT', reason: 'MAPPING_INVALID' });
            expect(by('linkedElsewhere')).toMatchObject({ action: 'CONFLICT', reason: 'LINKED_TO_OTHER_DEPARTMENT' });
            expect(plan.mappingIssues.map((i) => i.issue).sort()).toEqual(['NOT_IN_COMPANY', 'TARGET_ARCHIVED']);
            expect(plan.counts.LINK).toBe(11);
            expect(plan.managerAssignmentsForReview).toBe(2);
        });
        it('refuses conflicting duplicate mappings and targets in other companies', async () => {
            const plan = await migration.planTeamDepartmentMigration({
                companyId: f.companyId,
                mappings: [
                    { legacyDesignationId: ids.dev, departmentId: ids.engineering },
                    { legacyDesignationId: ids.dev, departmentId: ids.people },
                    { legacyDesignationId: ids.hr, departmentId: ids.bDept },
                    { legacyDesignationId: 'nope', departmentId: ids.people },
                ],
            });
            expect(plan.mappingIssues.map((i) => i.issue).sort()).toEqual(['DUPLICATE_WITH_DIFFERENT_TARGET', 'INVALID_ID', 'TARGET_NOT_IN_COMPANY']);
            expect(plan.counts.LINK).toBe(0);
        });
        it('applies in batches, resumes after an interruption, and is idempotent', async () => {
            const first = await migration.applyTeamDepartmentMigration(mapping(), { actor: 'test', batchSize: 4, maxBatches: 1 });
            expect(first.status).toBe('IN_PROGRESS');
            const resumed = await migration.applyTeamDepartmentMigration(mapping(), { actor: 'test', batchSize: 4, runId: first.runId });
            expect(resumed).toMatchObject({ status: 'COMPLETED', resumed: true });
            expect(resumed.counts.linked).toBe(11);
            expect(await Team.countDocuments({ companyId: f.companyA._id, organizationDepartmentId: oid(ids.engineering) })).toBe(11); // 10 + linkedElsewhere
            expect(await Team.countDocuments({ companyId: f.companyA._id, organizationDepartmentId: oid(ids.people) })).toBe(1);
            // Legacy references untouched.
            expect(await Team.countDocuments({ companyId: f.companyA._id, departmentId: oid(ids.dev) })).toBe(10);
            expect(await Team.countDocuments({ organizationDepartmentId: { $exists: true }, _id: oid(ids.unmappedTeam) })).toBe(0);

            const again = await migration.applyTeamDepartmentMigration(mapping(), { actor: 'test' });
            expect(again.counts.linked).toBe(0);
            const replan = await migration.planTeamDepartmentMigration(mapping());
            expect(replan.counts.LINK).toBe(0);
            await expect(migration.applyTeamDepartmentMigration({ ...mapping(), mappings: [] }, { actor: 'test', runId: first.runId })).rejects.toThrow(/different mapping/);

            const audit = await migration.OrganizationMigrationChange.countDocuments({ runId: first.runId });
            expect(audit).toBe(11);
            const run: any = await migration.OrganizationMigrationRun.findOne({ runId: first.runId }).lean();
            expect(run).toMatchObject({ status: 'COMPLETED', startedBy: 'test' });
        });
        it('prepares a rollback without executing it', async () => {
            const run: any = await migration.OrganizationMigrationRun.findOne({ status: 'COMPLETED', 'counts.linked': 11 }).lean();
            await Team.updateOne({ _id: oid(ids.dev0) }, { $set: { organizationDepartmentId: oid(ids.people) } }); // changed since
            const rollback = await migration.prepareRollback(run.runId);
            expect(rollback).toMatchObject({ total: 11, revertible: 10, changedSince: 1 });
            expect(await Team.countDocuments({ companyId: f.companyA._id, organizationDepartmentId: oid(ids.engineering) })).toBe(10);
        });
    });
});
