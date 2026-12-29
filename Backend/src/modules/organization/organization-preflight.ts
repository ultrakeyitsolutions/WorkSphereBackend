/**
 * Organization preflight (ORG 1I): a read-only report of the data the department migration
 * will meet. Writes nothing, creates no index or collection. Counts and record ids only: no
 * names of people, emails or free text (designation and team names are not printed either;
 * duplicate names are reported as groups of ids).
 *
 * What it looks at, per company:
 *   designations             total, active, groups whose names differ only by case/spacing
 *   teams                    legacy departmentId (a Designation id), free-text departmentName,
 *                            linked to a Department, unassigned; legacy ids that are missing or
 *                            belong to another company
 *   manager assignments      DEPARTMENT assignments and any departmentId (Designation ids),
 *                            missing or cross-company references
 *   company members          active members, members without a department membership,
 *                            missing or cross-company designation references
 *   departments              existing Department records: cross-company parents, missing
 *                            parents, cycles; memberships pointing at missing departments or members
 *   mapping                  each legacy designation id used as a "department" (by teams or
 *                            assignments) with its usage counts: these need an explicit mapping
 *   team positions (ORG 4)   leads who are not active members, teams with several managers
 *                            (possible "multi-lead" teams: only Team.leadId becomes TEAM_LEAD),
 *                            duplicate team codes, members outside the company, and position
 *                            records that would break the unique indexes (several active leads,
 *                            several active positions of one person in one team)
 */
import type { Db, ObjectId } from 'mongodb';

const ID = (v: unknown) => String(v);
const normalize = (name: unknown) => String(name ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLocaleLowerCase('en-US');

export interface OrganizationPreflightOptions {
    /** Only this company (id). Default: every company. */
    companyId?: string;
    /** Record ids listed per finding (0: counts only). */
    sampleSize?: number;
}

export interface PreflightFinding { count: number; sampleIds: string[] }
export interface LegacyMappingCandidate {
    legacyDesignationId: string;
    teams: number;
    managerAssignments: number;
    /** The designation exists in the same company. */
    resolvable: boolean;
}

export interface CompanyPreflight {
    companyId: string;
    designations: { total: number; active: number; duplicateNameGroupCount: number; duplicateNameGroups: string[][] };
    teams: {
        total: number;
        withLegacyDepartmentId: PreflightFinding;
        withLegacyDepartmentNameOnly: PreflightFinding;
        linkedToDepartment: PreflightFinding;
        unassigned: PreflightFinding;
        legacyReferenceMissing: PreflightFinding;
        legacyReferenceOtherCompany: PreflightFinding;
        linkedDepartmentMissingOrOtherCompany: PreflightFinding;
        /** ORG 4: Team.leadId is not an ACTIVE member of the company (shown as "no effective lead"). */
        leadNotActiveMember: PreflightFinding;
        /** ORG 4: several managerIds; only Team.leadId becomes the TEAM_LEAD position. */
        multipleManagers: PreflightFinding;
        /** ORG 4: live teams sharing a code (case-insensitive): new codes must be unique. */
        duplicateCodeGroups: string[][];
        /** ORG 4: memberIds that are not members of this company. */
        membersOutsideCompany: PreflightFinding;
        /** ORG 4: teams with more than one ACTIVE TEAM_LEAD record (active_team_lead_unique cannot be built). */
        multipleActiveLeadRecords: PreflightFinding;
        /** ORG 4: person+team pairs with more than one ACTIVE record (active_team_position_unique cannot be built). */
        duplicateActivePositions: PreflightFinding;
    };
    managerAssignments: {
        activeDepartmentAssignments: PreflightFinding;
        withDepartmentId: PreflightFinding;
        referenceMissing: PreflightFinding;
        referenceOtherCompany: PreflightFinding;
    };
    members: {
        active: number;
        withoutDepartmentMembership: PreflightFinding;
        designationMissing: PreflightFinding;
        designationOtherCompany: PreflightFinding;
    };
    departments: {
        total: number;
        byStatus: Record<string, number>;
        parentMissing: PreflightFinding;
        parentOtherCompany: PreflightFinding;
        inCycle: PreflightFinding;
        membershipsActive: number;
        membershipsDepartmentMissing: PreflightFinding;
        membershipsMemberMissing: PreflightFinding;
        duplicateActiveMemberships: PreflightFinding;
        multiplePrimaryMemberships: PreflightFinding;
        /** ORG 3: departments with more than one active HEAD (the active_department_head_unique index cannot be built). */
        multipleActiveHeads: PreflightFinding;
        /** ORG 7B: person+department pairs held more than once by ACTIVE / SUSPENDED memberships (reactivation would duplicate). */
        suspendedDuplicates: PreflightFinding;
        /** ORG 7B: SUSPENDED memberships still marked primary or holding HEAD / ASSISTANT_HEAD (written before ORG 7). */
        suspendedWithPrivileges: PreflightFinding;
        /** ORG 7B: active members with team memberships but no department membership (legacy-compatible; informational). */
        teamMembersWithoutDepartment: PreflightFinding;
    };
    /** Legacy designation ids used as departments (all of them unless --samples=0). */
    mappingRequiredCount: number;
    mappingRequired: LegacyMappingCandidate[];
    conflicts: string[];
}

export interface OrganizationPreflightReport {
    generatedAt: string;
    readOnly: true;
    scope: { companyId: string | null; companies: number };
    totals: Record<string, number>;
    companies: CompanyPreflight[];
    notes: string[];
}

const finding = (ids: unknown[], sampleSize: number): PreflightFinding => ({ count: ids.length, sampleIds: ids.slice(0, sampleSize).map(ID) });

/** Groups of ids whose names are equal once case, spacing and width are ignored. */
export function duplicateNameGroups(rows: Array<{ _id: unknown; name?: unknown }>): string[][] {
    const groups = new Map<string, string[]>();
    for (const row of rows) {
        const key = normalize(row.name);
        if (!key) continue;
        groups.set(key, [...(groups.get(key) ?? []), ID(row._id)]);
    }
    return [...groups.values()].filter((ids) => ids.length > 1);
}

/** Departments in a parent cycle (pure, bounded). */
export function departmentCycles(rows: Array<{ _id: unknown; parentDepartmentId?: unknown }>): string[] {
    const parentOf = new Map(rows.map((r) => [ID(r._id), r.parentDepartmentId ? ID(r.parentDepartmentId) : null]));
    const out: string[] = [];
    for (const start of parentOf.keys()) {
        let current = parentOf.get(start) ?? null;
        for (let steps = 0; current && steps <= rows.length; steps++) {
            if (current === start) { out.push(start); break; }
            current = parentOf.get(current) ?? null;
        }
    }
    return out;
}

async function companyReport(db: Db, companyId: ObjectId, sampleSize: number): Promise<CompanyPreflight> {
    const cid = ID(companyId);
    const [designations, teams, assignments, members, departments, memberships] = await Promise.all([
        db.collection('designations').find({ companyId }, { projection: { _id: 1, name: 1, isActive: 1 } }).toArray(),
        db.collection('teams').find({ companyId }, { projection: { _id: 1, departmentId: 1, departmentName: 1, organizationDepartmentId: 1, isArchived: 1, leadId: 1, managerIds: 1, memberIds: 1, code: 1 } }).toArray(),
        db.collection('managerassignments').find({ companyId, $or: [{ assignmentType: 'DEPARTMENT' }, { departmentId: { $ne: null } }] }, { projection: { _id: 1, assignmentType: 1, departmentId: 1, isActive: 1 } }).toArray(),
        db.collection('companymembers').find({ companyId }, { projection: { _id: 1, designationId: 1, status: 1, userId: 1 } }).toArray(),
        db.collection('departments').find({ companyId }, { projection: { _id: 1, parentDepartmentId: 1, status: 1 } }).toArray(),
        db.collection('departmentmemberships').find({ companyId }, { projection: { _id: 1, departmentId: 1, companyMemberId: 1, status: 1, isPrimary: 1, organizationalPosition: 1 } }).toArray(),
    ]);

    // ORG 4: position records (the collection may not exist yet: empty).
    const positionRecords = await db.collection('teammemberships').find({ companyId, status: 'ACTIVE' }, { projection: { _id: 1, teamId: 1, companyMemberId: 1, position: 1 } }).toArray();
    const designationIds = new Set(designations.map((d) => ID(d._id)));
    const departmentIds = new Set(departments.map((d) => ID(d._id)));
    const memberIds = new Set(members.map((m) => ID(m._id)));

    // Ids referenced but not in this company: missing everywhere, or in another company.
    const lookupOutside = async (collection: string, ids: string[]) => {
        const { ObjectId: Oid } = await import('mongodb');
        if (ids.length === 0) return new Set<string>();
        const found = await db.collection(collection).find({ _id: { $in: ids.map((id) => new Oid(id)) } }, { projection: { _id: 1 } }).toArray();
        return new Set(found.map((f) => ID(f._id)));
    };
    const foreignDesignationRefs = [...new Set([
        ...teams.filter((t) => t.departmentId && !designationIds.has(ID(t.departmentId))).map((t) => ID(t.departmentId)),
        ...assignments.filter((a) => a.departmentId && !designationIds.has(ID(a.departmentId))).map((a) => ID(a.departmentId)),
        ...members.filter((m) => m.designationId && !designationIds.has(ID(m.designationId))).map((m) => ID(m.designationId)),
    ])];
    const designationsElsewhere = await lookupOutside('designations', foreignDesignationRefs);
    const foreignDepartmentRefs = [...new Set([
        ...teams.filter((t) => t.organizationDepartmentId && !departmentIds.has(ID(t.organizationDepartmentId))).map((t) => ID(t.organizationDepartmentId)),
        ...departments.filter((d) => d.parentDepartmentId && !departmentIds.has(ID(d.parentDepartmentId))).map((d) => ID(d.parentDepartmentId)),
    ])];
    const departmentsElsewhere = await lookupOutside('departments', foreignDepartmentRefs);

    const liveTeams = teams.filter((t) => t.isArchived !== true);
    const legacyTeams = liveTeams.filter((t) => t.departmentId);
    const activeAssignments = assignments.filter((a) => a.isActive !== false);
    const activeMembers = members.filter((m) => m.status === 'ACTIVE');
    const activeMemberships = memberships.filter((m) => m.status === 'ACTIVE');
    const withMembership = new Set(activeMemberships.map((m) => ID(m.companyMemberId)));

    // ORG 7B: pairs held by more than one ACTIVE / SUSPENDED membership; members only in teams.
    const holdingCounts = new Map<string, number>();
    for (const m of memberships) {
        if (m.status !== 'ACTIVE' && m.status !== 'SUSPENDED') continue;
        const pair = `${ID(m.companyMemberId)}:${ID(m.departmentId)}`;
        holdingCounts.set(pair, (holdingCounts.get(pair) ?? 0) + 1);
    }
    const holdingDuplicates = [...holdingCounts.entries()].filter(([, n]) => n > 1).map(([pair]) => pair.split(':')[0]);
    const withDepartment = new Set(memberships.filter((m) => m.status === 'ACTIVE').map((m) => ID(m.companyMemberId)));
    const userToMember = new Map(members.filter((m) => m.status === 'ACTIVE' && m.userId).map((m) => [ID(m.userId), ID(m._id)]));
    const inTeams = new Set<string>();
    for (const t of teams) {
        if (t.isArchived === true) continue;
        for (const uid of [...(t.leadId ? [t.leadId] : []), ...((t.memberIds as unknown[]) ?? [])]) { const cm = userToMember.get(ID(uid)); if (cm) inTeams.add(cm); }
    }
    const teamOnlyMembers = [...inTeams].filter((cm) => !withDepartment.has(cm));
    const pairCounts = new Map<string, number>();
    const primaryCounts = new Map<string, number>();
    const headCounts = new Map<string, number>();
    for (const m of activeMemberships) {
        const pair = `${ID(m.companyMemberId)}:${ID(m.departmentId)}`;
        pairCounts.set(pair, (pairCounts.get(pair) ?? 0) + 1);
        if (String(m.organizationalPosition ?? '').toUpperCase() === 'HEAD') headCounts.set(ID(m.departmentId), (headCounts.get(ID(m.departmentId)) ?? 0) + 1);
        if (m.isPrimary) primaryCounts.set(ID(m.companyMemberId), (primaryCounts.get(ID(m.companyMemberId)) ?? 0) + 1);
    }

    const activeUserIds = new Set(members.filter((m) => m.status === 'ACTIVE' && m.userId).map((m) => ID(m.userId)));
    const companyUserIds = new Set(members.filter((m) => m.userId).map((m) => ID(m.userId)));
    const leadRecordCounts = new Map<string, number>();
    const positionPairCounts = new Map<string, number>();
    for (const r of positionRecords) {
        if (r.position === 'TEAM_LEAD') leadRecordCounts.set(ID(r.teamId), (leadRecordCounts.get(ID(r.teamId)) ?? 0) + 1);
        const pair = `${ID(r.teamId)}:${ID(r.companyMemberId)}`;
        positionPairCounts.set(pair, (positionPairCounts.get(pair) ?? 0) + 1);
    }
    const teamCodeGroups = duplicateNameGroups(liveTeams.filter((t) => t.code).map((t) => ({ _id: t._id, name: t.code })));

    const byStatus: Record<string, number> = {};
    for (const d of departments) byStatus[String(d.status ?? 'UNKNOWN')] = (byStatus[String(d.status ?? 'UNKNOWN')] ?? 0) + 1;

    // Legacy designation ids used as departments: each needs an explicit mapping.
    const usage = new Map<string, { teams: number; managerAssignments: number }>();
    for (const t of legacyTeams) {
        const u = usage.get(ID(t.departmentId)) ?? { teams: 0, managerAssignments: 0 };
        u.teams++; usage.set(ID(t.departmentId), u);
    }
    for (const a of activeAssignments.filter((x) => x.departmentId)) {
        const u = usage.get(ID(a.departmentId)) ?? { teams: 0, managerAssignments: 0 };
        u.managerAssignments++; usage.set(ID(a.departmentId), u);
    }
    const mappingRequired = [...usage.entries()].map(([legacyDesignationId, u]) => ({
        legacyDesignationId, ...u, resolvable: designationIds.has(legacyDesignationId),
    })).sort((a, b) => b.teams + b.managerAssignments - (a.teams + a.managerAssignments));

    const report: CompanyPreflight = {
        companyId: cid,
        designations: {
            total: designations.length,
            active: designations.filter((d) => d.isActive !== false).length,
            duplicateNameGroupCount: duplicateNameGroups(designations).length,
            duplicateNameGroups: sampleSize > 0 ? duplicateNameGroups(designations).slice(0, sampleSize) : [],
        },
        teams: {
            total: liveTeams.length,
            withLegacyDepartmentId: finding(legacyTeams.map((t) => t._id), sampleSize),
            withLegacyDepartmentNameOnly: finding(liveTeams.filter((t) => !t.departmentId && t.departmentName).map((t) => t._id), sampleSize),
            linkedToDepartment: finding(liveTeams.filter((t) => t.organizationDepartmentId).map((t) => t._id), sampleSize),
            unassigned: finding(liveTeams.filter((t) => !t.organizationDepartmentId && !t.departmentId && !t.departmentName).map((t) => t._id), sampleSize),
            legacyReferenceMissing: finding(legacyTeams.filter((t) => !designationIds.has(ID(t.departmentId)) && !designationsElsewhere.has(ID(t.departmentId))).map((t) => t._id), sampleSize),
            legacyReferenceOtherCompany: finding(legacyTeams.filter((t) => designationsElsewhere.has(ID(t.departmentId))).map((t) => t._id), sampleSize),
            linkedDepartmentMissingOrOtherCompany: finding(liveTeams.filter((t) => t.organizationDepartmentId && !departmentIds.has(ID(t.organizationDepartmentId))).map((t) => t._id), sampleSize),
            leadNotActiveMember: finding(liveTeams.filter((t) => t.leadId && !activeUserIds.has(ID(t.leadId))).map((t) => t._id), sampleSize),
            multipleManagers: finding(liveTeams.filter((t) => Array.isArray(t.managerIds) && new Set(t.managerIds.map(ID)).size > 1).map((t) => t._id), sampleSize),
            duplicateCodeGroups: sampleSize > 0 ? teamCodeGroups.slice(0, sampleSize) : [],
            membersOutsideCompany: finding(liveTeams.filter((t) => (t.memberIds ?? []).some((m: unknown) => !companyUserIds.has(ID(m)))).map((t) => t._id), sampleSize),
            multipleActiveLeadRecords: finding([...leadRecordCounts.entries()].filter(([, n]) => n > 1).map(([id]) => id), sampleSize),
            duplicateActivePositions: finding([...positionPairCounts.entries()].filter(([, n]) => n > 1).map(([pair]) => pair.split(':')[0]), sampleSize),
        },
        managerAssignments: {
            activeDepartmentAssignments: finding(activeAssignments.filter((a) => a.assignmentType === 'DEPARTMENT').map((a) => a._id), sampleSize),
            withDepartmentId: finding(activeAssignments.filter((a) => a.departmentId).map((a) => a._id), sampleSize),
            referenceMissing: finding(activeAssignments.filter((a) => a.departmentId && !designationIds.has(ID(a.departmentId)) && !designationsElsewhere.has(ID(a.departmentId))).map((a) => a._id), sampleSize),
            referenceOtherCompany: finding(activeAssignments.filter((a) => a.departmentId && designationsElsewhere.has(ID(a.departmentId))).map((a) => a._id), sampleSize),
        },
        members: {
            active: activeMembers.length,
            withoutDepartmentMembership: finding(activeMembers.filter((m) => !withMembership.has(ID(m._id))).map((m) => m._id), sampleSize),
            designationMissing: finding(members.filter((m) => m.designationId && !designationIds.has(ID(m.designationId)) && !designationsElsewhere.has(ID(m.designationId))).map((m) => m._id), sampleSize),
            designationOtherCompany: finding(members.filter((m) => m.designationId && designationsElsewhere.has(ID(m.designationId))).map((m) => m._id), sampleSize),
        },
        departments: {
            total: departments.length,
            byStatus,
            parentMissing: finding(departments.filter((d) => d.parentDepartmentId && !departmentIds.has(ID(d.parentDepartmentId)) && !departmentsElsewhere.has(ID(d.parentDepartmentId))).map((d) => d._id), sampleSize),
            parentOtherCompany: finding(departments.filter((d) => d.parentDepartmentId && departmentsElsewhere.has(ID(d.parentDepartmentId))).map((d) => d._id), sampleSize),
            inCycle: finding(departmentCycles(departments), sampleSize),
            membershipsActive: activeMemberships.length,
            membershipsDepartmentMissing: finding(memberships.filter((m) => !departmentIds.has(ID(m.departmentId))).map((m) => m._id), sampleSize),
            membershipsMemberMissing: finding(memberships.filter((m) => !memberIds.has(ID(m.companyMemberId))).map((m) => m._id), sampleSize),
            duplicateActiveMemberships: finding([...pairCounts.entries()].filter(([, n]) => n > 1).map(([pair]) => pair.split(':')[0]), sampleSize),
            multiplePrimaryMemberships: finding([...primaryCounts.entries()].filter(([, n]) => n > 1).map(([id]) => id), sampleSize),
            multipleActiveHeads: finding([...headCounts.entries()].filter(([, n]) => n > 1).map(([id]) => id), sampleSize),
            suspendedDuplicates: finding(holdingDuplicates, sampleSize),
            suspendedWithPrivileges: finding(memberships.filter((m) => m.status === 'SUSPENDED' && (m.isPrimary || m.organizationalPosition === 'HEAD' || m.organizationalPosition === 'ASSISTANT_HEAD')).map((m) => m._id), sampleSize),
            teamMembersWithoutDepartment: finding(teamOnlyMembers, sampleSize),
        },
        mappingRequiredCount: mappingRequired.length,
        mappingRequired: sampleSize > 0 ? mappingRequired : [],
        conflicts: [],
    };

    const c = report.conflicts;
    if (report.teams.legacyReferenceOtherCompany.count) c.push('TEAM_LEGACY_DEPARTMENT_OTHER_COMPANY');
    if (report.teams.legacyReferenceMissing.count) c.push('TEAM_LEGACY_DEPARTMENT_MISSING');
    if (report.teams.linkedDepartmentMissingOrOtherCompany.count) c.push('TEAM_DEPARTMENT_LINK_INVALID');
    if (report.managerAssignments.referenceOtherCompany.count) c.push('ASSIGNMENT_DEPARTMENT_OTHER_COMPANY');
    if (report.managerAssignments.referenceMissing.count) c.push('ASSIGNMENT_DEPARTMENT_MISSING');
    if (report.members.designationOtherCompany.count) c.push('MEMBER_DESIGNATION_OTHER_COMPANY');
    if (report.designations.duplicateNameGroupCount) c.push('DUPLICATE_DESIGNATION_NAMES');
    if (report.departments.inCycle.count) c.push('DEPARTMENT_CYCLE');
    if (report.departments.parentOtherCompany.count) c.push('DEPARTMENT_PARENT_OTHER_COMPANY');
    if (report.departments.parentMissing.count) c.push('DEPARTMENT_PARENT_MISSING');
    if (report.departments.duplicateActiveMemberships.count) c.push('DUPLICATE_ACTIVE_MEMBERSHIP');
    if (report.departments.multiplePrimaryMemberships.count) c.push('MULTIPLE_PRIMARY_MEMBERSHIPS');
    if (report.departments.multipleActiveHeads.count) c.push('MULTIPLE_ACTIVE_HEADS');
    if (report.departments.suspendedDuplicates.count) c.push('SUSPENDED_MEMBERSHIP_DUPLICATES');
    if (report.departments.suspendedWithPrivileges.count) c.push('SUSPENDED_MEMBERSHIP_PRIVILEGES');
    if (report.teams.multipleActiveLeadRecords.count) c.push('TEAM_MULTIPLE_ACTIVE_LEADS');
    if (report.teams.duplicateActivePositions.count) c.push('TEAM_DUPLICATE_ACTIVE_POSITIONS');
    if (teamCodeGroups.length) c.push('TEAM_DUPLICATE_CODES');
    if (report.teams.leadNotActiveMember.count) c.push('TEAM_LEAD_NOT_ACTIVE_MEMBER');
    if (mappingRequired.length) c.push('LEGACY_DEPARTMENT_REFERENCES_NEED_MAPPING');
    return report;
}

/** Runs the read-only preflight on a database handle. */
export async function runOrganizationPreflight(db: Db, options: OrganizationPreflightOptions = {}): Promise<OrganizationPreflightReport> {
    const sampleSize = options.sampleSize ?? 10;
    const { ObjectId: Oid } = await import('mongodb');
    if (options.companyId && !/^[a-f0-9]{24}$/i.test(options.companyId)) throw new Error('--company must be a company id');
    const companyFilter = options.companyId ? { _id: new Oid(options.companyId) } : {};
    const companies = await db.collection('companies').find(companyFilter, { projection: { _id: 1 } }).toArray();

    const reports: CompanyPreflight[] = [];
    for (const company of companies) reports.push(await companyReport(db, company._id as ObjectId, sampleSize));

    const sum = (pick: (r: CompanyPreflight) => number) => reports.reduce((n, r) => n + pick(r), 0);
    return {
        generatedAt: new Date().toISOString(),
        readOnly: true,
        scope: { companyId: options.companyId ?? null, companies: companies.length },
        totals: {
            companies: companies.length,
            designations: sum((r) => r.designations.total),
            teams: sum((r) => r.teams.total),
            teamsWithLegacyDepartmentId: sum((r) => r.teams.withLegacyDepartmentId.count),
            teamsLinkedToDepartment: sum((r) => r.teams.linkedToDepartment.count),
            teamsUnassigned: sum((r) => r.teams.unassigned.count),
            activeDepartmentManagerAssignments: sum((r) => r.managerAssignments.activeDepartmentAssignments.count),
            activeMembers: sum((r) => r.members.active),
            activeMembersWithoutDepartment: sum((r) => r.members.withoutDepartmentMembership.count),
            departments: sum((r) => r.departments.total),
            legacyReferencesNeedingMapping: sum((r) => r.mappingRequiredCount),
            companiesWithConflicts: reports.filter((r) => r.conflicts.length > 0).length,
        },
        companies: reports,
        notes: [
            'Read-only: nothing was written.',
            'Team.departmentId and ManagerAssignment.departmentId refer to Designation records (job titles), not departments.',
            'Designations are never converted to departments automatically: each legacy reference needs an explicit mapping.',
            'Attendance, live/detailed monitoring and workload filters named departmentId match CompanyMember.designationId; they are unchanged.',
        ],
    };
}

/** Plain-text summary for the terminal. */
export function formatOrganizationPreflight(report: OrganizationPreflightReport): string {
    const lines = [`Organization preflight (read-only) — ${report.generatedAt}`, ''];
    for (const [key, value] of Object.entries(report.totals)) lines.push(`  ${key.padEnd(36)} ${value}`);
    for (const company of report.companies) {
        if (company.conflicts.length === 0 && company.mappingRequiredCount === 0) continue;
        lines.push('', `Company ${company.companyId}: ${company.conflicts.join(', ') || 'no conflicts'}`);
        for (const m of company.mappingRequired.slice(0, 10)) {
            lines.push(`  legacy ${m.legacyDesignationId}: ${m.teams} team(s), ${m.managerAssignments} assignment(s)${m.resolvable ? '' : ' [unresolvable]'}`);
        }
    }
    lines.push('', ...report.notes.map((n) => `Note: ${n}`));
    return lines.join('\n');
}
