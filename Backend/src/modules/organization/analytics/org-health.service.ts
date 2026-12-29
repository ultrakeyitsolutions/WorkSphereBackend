/**
 * ORG 12D: organization health (READ ONLY). Finds structural problems and explains how to fix them
 * with the existing management screens. Nothing here repairs, deletes or changes data.
 *
 * Every check is one aggregation or one indexed query over this company's records (no query per
 * unit or person). Each issue type reports its exact `count`; the listed issues are capped per type
 * (SAMPLE_LIMIT) and the summary says so (`sampleLimited`), so a large problem is never hidden.
 *
 * Not issues: several active department memberships of one person (multiple memberships are
 * supported); a secondary membership without leadership; an employee in several teams.
 */
import { Types } from 'mongoose';
import { DepartmentMembership } from '../department-membership.model';
import { TeamMembership } from '../../teams/organization/team-membership.model';
import { CompanyMember } from '../../companyadmin/invitations/company-member.model';
import { User } from '../../users/user.model';
import { OrgDelegation } from '../delegations/delegation.model';
import { OrgApprovalRequest } from '../approvals/approval.models';
import { OrgPermissionPolicy } from '../permissions/org-permission.models';
import { OPEN_STATUSES } from '../approvals/approval.types';
import { isOrgEditable } from '../permissions/org-permission-catalogue';
import { loadDepartments, loadTeams } from './org-analytics.service';
import type { HealthIssue, HealthIssueType, HealthLink, HealthReport, HealthSeverity, HealthTypeSummary, HealthUnit } from './org-analytics.types';

const oid = (id: unknown) => new Types.ObjectId(String(id));
export const SAMPLE_LIMIT = 100;
const ACTING_TYPES = ['ACTING_DEPARTMENT_HEAD', 'ACTING_TEAM_LEAD'];

export const ISSUE_INFO: Record<HealthIssueType, { severity: HealthSeverity; label: string; resolution: string }> = {
    DEPARTMENT_WITHOUT_HEAD: { severity: 'WARNING', label: 'Departments without an effective head', resolution: 'Open the department\u2019s Leadership tab and assign a head, or arrange an acting head with a temporary delegation.' },
    TEAM_WITHOUT_LEAD: { severity: 'WARNING', label: 'Teams without an effective lead', resolution: 'Open the team\u2019s Leadership tab and assign a team lead, or arrange an acting lead with a temporary delegation.' },
    DUPLICATE_ACTIVE_HEAD: { severity: 'CRITICAL', label: 'Departments with more than one active head', resolution: 'Keep one head in the department\u2019s Leadership tab and change the others to assistant head or member. Run the organization preflight before the unique indexes are built.' },
    DUPLICATE_ACTIVE_TEAM_LEAD: { severity: 'CRITICAL', label: 'Teams with more than one active lead record', resolution: 'Open the team\u2019s Leadership tab, keep one lead and change the others\u2019 position.' },
    TEAM_LEAD_RECORD_MISMATCH: { severity: 'WARNING', label: 'Teams whose lead differs between the team and its position records', resolution: 'Assign the intended lead again in the team\u2019s Leadership tab; this realigns both records.' },
    DUPLICATE_ACTIVE_PRIMARY: { severity: 'CRITICAL', label: 'Employees with more than one active primary department', resolution: 'Open the employee\u2019s Organization tab and change one membership to secondary.' },
    EMPLOYEE_WITHOUT_PRIMARY: { severity: 'WARNING', label: 'Employees with departments but no primary department', resolution: 'Open the employee\u2019s Organization tab and make one membership primary.' },
    EMPLOYEE_WITHOUT_DEPARTMENT: { severity: 'INFORMATION', label: 'Active employees without any department', resolution: 'Add the employees to a department (Department details \u2192 Members \u2192 Add, or bulk assignment).' },
    ORPHANED_DEPARTMENT_MEMBERSHIP: { severity: 'WARNING', label: 'Active memberships in archived or missing departments, or of people no longer in the company', resolution: 'End the membership from the employee\u2019s Organization tab, or restore the department if it was archived by mistake.' },
    ORPHANED_TEAM_MEMBERSHIP: { severity: 'WARNING', label: 'Active team positions in archived or missing teams', resolution: 'Restore the team, or remove the person from it in the team\u2019s Members tab.' },
    UNMAPPED_TEAM: { severity: 'INFORMATION', label: 'Teams without a department', resolution: 'Open Teams \u2192 Teams Without Department and map each team to its department.' },
    TEAM_IN_INACTIVE_DEPARTMENT: { severity: 'WARNING', label: 'Active teams in inactive or archived departments', resolution: 'Move the team to an active department (team transfer) or reactivate the department.' },
    INACTIVE_EMPLOYEE_IN_POSITION: { severity: 'WARNING', label: 'Leadership positions held by inactive or suspended employees', resolution: 'Replace the leader in the department or team Leadership tab. The position grants nothing while the employee is not active.' },
    INVALID_REPORTING_RELATIONSHIP: { severity: 'WARNING', label: 'Team members reporting to someone who is not an active lead or operator of the team', resolution: 'Change the reporting person in the team\u2019s Reporting tab.' },
    CIRCULAR_HIERARCHY: { severity: 'CRITICAL', label: 'Departments in a parent loop', resolution: 'Edit one department of the loop and choose a different parent (or none).' },
    INCONSISTENT_COMPANY_REFERENCE: { severity: 'CRITICAL', label: 'Records pointing to another company\u2019s department or employee', resolution: 'Contact support: these records were not created through the organization screens. Nothing of the other company is shown or used.' },
    EXPIRED_DELEGATION_NOT_CLOSED: { severity: 'WARNING', label: 'Delegations past their end time still marked in force', resolution: 'The access engine already ignores them (end time checked on every request). The scheduler closes them on its next run; revoke them from Delegations if they stay.' },
    INVALID_DELEGATION_PARTICIPANT: { severity: 'WARNING', label: 'Delegations in force whose holder or delegate is no longer an active employee', resolution: 'Revoke the delegation from Delegations and arrange a new one if cover is still needed.' },
    OVERDUE_APPROVAL: { severity: 'WARNING', label: 'Approval requests past their deadline', resolution: 'Open Requests & Approvals \u2192 Overdue and decide or escalate the requests.' },
    APPROVAL_EXECUTION_FAILED: { severity: 'CRITICAL', label: 'Approved requests whose change could not be applied', resolution: 'Open the request, review the error and retry, or cancel it and make the change directly.' },
    APPROVAL_NEEDS_REVIEW: { severity: 'WARNING', label: 'Requests waiting for an administrator\u2019s review', resolution: 'Open the request: resolve the conflict, choose approvers or cancel it.' },
    UNPUBLISHED_PERMISSION_DRAFT: { severity: 'INFORMATION', label: 'Unpublished permission policy drafts', resolution: 'Open Permissions, review the draft and publish or discard it. Drafts never affect access.' },
    ORPHANED_PERMISSION_POLICY: { severity: 'WARNING', label: 'Published policies for archived or missing departments or teams', resolution: 'Open Permissions and clear the policy (it applies to nobody while its unit is archived).' },
    UNSUPPORTED_POLICY_RULE: { severity: 'WARNING', label: 'Published policy rules for permissions the organization layer does not enforce', resolution: 'Open the policy in Permissions and republish it: unsupported rules are removed and listed.' },
};

const SEVERITY_ORDER: Record<HealthSeverity, number> = { CRITICAL: 0, WARNING: 1, INFORMATION: 2 };

interface Found { count: number; items: Array<Omit<HealthIssue, 'type' | 'severity' | 'resolution' | 'detectedAt'>> }

export class OrganizationHealthService {
    static async report(companyId: string, options: { severity?: HealthSeverity | null; type?: HealthIssueType | null; page: number; limit: number }): Promise<HealthReport> {
        const found = await this.scan(companyId);
        const now = new Date().toISOString();
        const types: HealthTypeSummary[] = [];
        const all: HealthIssue[] = [];
        for (const [type, f] of Object.entries(found) as Array<[HealthIssueType, Found]>) {
            const info = ISSUE_INFO[type];
            if (f.count > 0) types.push({ type, severity: info.severity, count: f.count, sampleLimited: f.items.length < f.count, label: info.label });
            for (const item of f.items) all.push({ ...item, type, severity: info.severity, resolution: info.resolution, detectedAt: now });
        }
        types.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || b.count - a.count);
        const totals = { CRITICAL: 0, WARNING: 0, INFORMATION: 0, all: 0 };
        for (const t of types) { totals[t.severity] += t.count; totals.all += t.count; }
        const filtered = all
            .filter((i) => (!options.severity || i.severity === options.severity) && (!options.type || i.type === options.type))
            .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.type.localeCompare(b.type) || String(a.unit.name).localeCompare(String(b.unit.name)));
        const start = (options.page - 1) * options.limit;
        return {
            generatedAt: now,
            readOnly: true,
            totals,
            types,
            items: filtered.slice(start, start + options.limit),
            pagination: { page: options.page, limit: options.limit, total: filtered.length, totalPages: Math.max(1, Math.ceil(filtered.length / options.limit)) },
            notes: [
                'Read only: nothing is repaired or deleted automatically.',
                `Counts are exact. At most ${SAMPLE_LIMIT} issues are listed per type; a type marked sampleLimited has more than are listed.`,
                'Several department memberships of one person are supported and are not reported as conflicts.',
            ],
        };
    }

    /** All checks, in parallel. */
    static async scan(companyId: string): Promise<Record<HealthIssueType, Found>> {
        const company = oid(companyId);
        const now = new Date();
        const [depts, teams] = await Promise.all([loadDepartments(companyId), loadTeams(companyId)]);
        const teamById = new Map(teams.map((t) => [t.id, t]));
        const deptName = (id: unknown) => (id ? depts.byId.get(String(id))?.name ?? null : null);
        const deptUnit = (id: string): HealthUnit => ({ kind: 'DEPARTMENT', id, name: deptName(id) });
        const teamUnit = (id: string): HealthUnit => ({ kind: 'TEAM', id, name: teamById.get(id)?.name ?? null });
        const deptLink = (id: string): HealthLink => ({ screen: 'DEPARTMENT', id, focus: `dept:${id}` });
        const teamLink = (id: string): HealthLink => ({ screen: 'TEAM', id, focus: `team:${id}` });
        const cap = <T>(rows: T[]) => rows.slice(0, SAMPLE_LIMIT);

        const [
            headRows, actingRows, dupHeads, dupPrimary, primaryless, noDeptCount, deptMemberships, teamLeadRecords, teamPositionRows,
            reportingRows, delegations, requestCounts, requestRows, drafts, published,
        ] = await Promise.all([
            // Active heads with their employee status.
            (DepartmentMembership as any).aggregate([
                { $match: { companyId: company, status: 'ACTIVE', organizationalPosition: { $in: ['HEAD', 'ASSISTANT_HEAD'] } } },
                { $lookup: { from: CompanyMember.collection.name, localField: 'companyMemberId', foreignField: '_id', as: 'cm', pipeline: [{ $project: { status: 1, companyId: 1, userId: 1 } }] } },
                { $project: { departmentId: 1, companyMemberId: 1, organizationalPosition: 1, cmStatus: { $first: '$cm.status' }, cmCompany: { $first: '$cm.companyId' } } },
            ]),
            OrgDelegation.find({ companyId: company, type: { $in: ACTING_TYPES as any }, status: 'ACTIVE', startAt: { $lte: now }, endAt: { $gt: now } }, 'type departmentId teamId', { lean: true }),
            (DepartmentMembership as any).aggregate([
                { $match: { companyId: company, status: 'ACTIVE', organizationalPosition: 'HEAD' } },
                { $group: { _id: '$departmentId', n: { $sum: 1 }, people: { $push: '$companyMemberId' } } }, { $match: { n: { $gt: 1 } } },
            ]),
            (DepartmentMembership as any).aggregate([
                { $match: { companyId: company, status: 'ACTIVE', isPrimary: true } },
                { $group: { _id: '$companyMemberId', n: { $sum: 1 }, departments: { $push: '$departmentId' } } }, { $match: { n: { $gt: 1 } } },
            ]),
            // Active employees with active memberships but no primary (count + sample).
            (DepartmentMembership as any).aggregate([
                { $match: { companyId: company, status: 'ACTIVE' } },
                { $group: { _id: '$companyMemberId', primary: { $max: { $cond: [{ $eq: ['$isPrimary', true] }, 1, 0] } } } },
                { $match: { primary: 0 } },
                { $lookup: { from: CompanyMember.collection.name, localField: '_id', foreignField: '_id', as: 'cm', pipeline: [{ $project: { status: 1, memberType: 1 } }] } },
                { $match: { 'cm.status': 'ACTIVE', 'cm.memberType': { $ne: 'CLIENT' } } },
                { $facet: { count: [{ $count: 'n' }], sample: [{ $limit: SAMPLE_LIMIT }, { $project: { _id: 1 } }] } },
            ]),
            // Active employees with no active department membership.
            (CompanyMember as any).aggregate([
                { $match: { companyId: company, status: 'ACTIVE', memberType: { $ne: 'CLIENT' } } },
                { $lookup: { from: DepartmentMembership.collection.name, let: { cm: '$_id' }, as: 'm', pipeline: [{ $match: { $expr: { $eq: ['$companyMemberId', '$$cm'] }, status: 'ACTIVE', companyId: company } }, { $limit: 1 }, { $project: { _id: 1 } }] } },
                { $match: { m: { $size: 0 } } },
                { $facet: { count: [{ $count: 'n' }], sample: [{ $limit: SAMPLE_LIMIT }, { $project: { _id: 1 } }] } },
            ]),
            // Active memberships whose department is not live or whose person is not of this company.
            (DepartmentMembership as any).aggregate([
                { $match: { companyId: company, status: 'ACTIVE' } },
                { $lookup: { from: CompanyMember.collection.name, localField: 'companyMemberId', foreignField: '_id', as: 'cm', pipeline: [{ $project: { companyId: 1, status: 1 } }] } },
                { $project: { departmentId: 1, companyMemberId: 1, organizationalPosition: 1, cmCompany: { $first: '$cm.companyId' }, cmStatus: { $first: '$cm.status' } } },
                { $match: { $or: [{ departmentId: { $nin: depts.list.filter((d) => d.status !== 'ARCHIVED').map((d) => oid(d.id)) } }, { cmCompany: { $ne: company } }, { cmStatus: { $ne: 'ACTIVE' }, organizationalPosition: 'MEMBER' }] } },
                { $facet: { count: [{ $count: 'n' }], sample: [{ $limit: SAMPLE_LIMIT * 2 }] } },
            ]),
            TeamMembership.find({ companyId: company, status: 'ACTIVE', position: 'TEAM_LEAD' }, 'teamId companyMemberId userId', { lean: true }),
            // Active team positions with their team and employee status.
            (TeamMembership as any).aggregate([
                { $match: { companyId: company, status: 'ACTIVE', position: { $in: ['TEAM_LEAD', 'TEAM_OPERATOR', 'TEAM_MEMBER'] } } },
                { $lookup: { from: CompanyMember.collection.name, localField: 'companyMemberId', foreignField: '_id', as: 'cm', pipeline: [{ $project: { status: 1 } }] } },
                { $project: { teamId: 1, companyMemberId: 1, position: 1, cmStatus: { $first: '$cm.status' } } },
                { $match: { $or: [{ teamId: { $nin: teams.filter((t) => t.status !== 'ARCHIVED').map((t) => oid(t.id)) } }, { cmStatus: { $ne: 'ACTIVE' }, position: { $in: ['TEAM_LEAD', 'TEAM_OPERATOR'] } }] } },
                { $facet: { count: [{ $count: 'n' }], sample: [{ $limit: SAMPLE_LIMIT * 2 }] } },
            ]),
            // Reporting to someone who is not an active lead or operator of the same team.
            (TeamMembership as any).aggregate([
                { $match: { companyId: company, status: 'ACTIVE', reportsToCompanyMemberId: { $type: 'objectId' } } },
                { $lookup: { from: TeamMembership.collection.name, let: { t: '$teamId', r: '$reportsToCompanyMemberId' }, as: 'to', pipeline: [{ $match: { $expr: { $and: [{ $eq: ['$teamId', '$$t'] }, { $eq: ['$companyMemberId', '$$r'] }] }, status: 'ACTIVE', position: { $in: ['TEAM_LEAD', 'TEAM_OPERATOR'] } } }, { $limit: 1 }, { $project: { _id: 1 } }] } },
                { $match: { to: { $size: 0 } } },
                { $facet: { count: [{ $count: 'n' }], sample: [{ $limit: SAMPLE_LIMIT }, { $project: { teamId: 1, companyMemberId: 1 } }] } },
            ]),
            OrgDelegation.find({ companyId: company, status: { $in: ['ACTIVE', 'SCHEDULED'] as any } }, 'type status sourceCompanyMemberId delegateCompanyMemberId departmentId teamId endAt', { lean: true }).limit(5000),
            (OrgApprovalRequest as any).aggregate([
                { $match: { companyId: company } },
                { $group: {
                    _id: null,
                    overdue: { $sum: { $cond: [{ $and: [{ $in: ['$status', [...OPEN_STATUSES]] }, { $ne: ['$dueAt', null] }, { $lt: ['$dueAt', now] }] }, 1, 0] } },
                    failed: { $sum: { $cond: [{ $eq: ['$status', 'EXECUTION_FAILED'] }, 1, 0] } },
                    review: { $sum: { $cond: [{ $eq: ['$status', 'NEEDS_REVIEW'] }, 1, 0] } },
                } },
            ]),
            OrgApprovalRequest.find({ companyId: company, $or: [{ status: { $in: ['EXECUTION_FAILED', 'NEEDS_REVIEW'] as any } }, { status: { $in: [...OPEN_STATUSES] as any }, dueAt: { $ne: null, $lt: now } }] }, 'number title status dueAt', { lean: true }).sort({ dueAt: 1 }).limit(SAMPLE_LIMIT * 3),
            OrgPermissionPolicy.find({ companyId: company, status: 'DRAFT' }, 'targetType targetId targetKey position updatedAt', { lean: true }).limit(SAMPLE_LIMIT + 1),
            OrgPermissionPolicy.find({ companyId: company, status: 'PUBLISHED' }, 'targetType targetId targetKey position rules', { lean: true }),
        ]);

        // Names of the people mentioned (one query; names only).
        const mentioned = new Set<string>();
        const facet = (x: any[]) => ({ count: x[0]?.count?.[0]?.n ?? 0, sample: (x[0]?.sample ?? []) as any[] });
        const pf = facet(primaryless); const nd = facet(noDeptCount); const om = facet(deptMemberships); const tp = facet(teamPositionRows); const rr = facet(reportingRows);
        for (const r of [...headRows, ...dupHeads.flatMap((d: any) => d.people.map((p: any) => ({ companyMemberId: p }))), ...dupPrimary.map((d: any) => ({ companyMemberId: d._id })), ...pf.sample.map((s) => ({ companyMemberId: s._id })), ...nd.sample.map((s) => ({ companyMemberId: s._id })), ...om.sample, ...tp.sample, ...rr.sample, ...(delegations as any[]).flatMap((d) => [{ companyMemberId: d.sourceCompanyMemberId }, { companyMemberId: d.delegateCompanyMemberId }])] as any[]) {
            if (r?.companyMemberId) mentioned.add(String(r.companyMemberId));
        }
        const people = await this.names(companyId, [...mentioned]);
        const person = (id: unknown) => ({ companyMemberId: String(id), userId: people.get(String(id))?.userId ?? null, name: people.get(String(id))?.name ?? null });
        const status = (id: unknown) => people.get(String(id))?.status ?? null;

        const out = {} as Record<HealthIssueType, Found>;
        const set = (type: HealthIssueType, count: number, items: Found['items']) => { out[type] = { count, items: cap(items) }; };

        // ── Leadership ──────────────────────────────────────────────────────────
        const effectiveHead = new Set((headRows as any[]).filter((h) => h.organizationalPosition === 'HEAD' && h.cmStatus === 'ACTIVE' && String(h.cmCompany) === companyId).map((h) => String(h.departmentId)));
        const actingHead = new Set((actingRows as any[]).filter((d) => d.type === 'ACTING_DEPARTMENT_HEAD' && d.departmentId).map((d) => String(d.departmentId)));
        const headless = depts.list.filter((d) => d.status === 'ACTIVE' && !effectiveHead.has(d.id) && !actingHead.has(d.id));
        set('DEPARTMENT_WITHOUT_HEAD', headless.length, headless.map((d) => ({ unit: deptUnit(d.id), people: [], explanation: `${d.name} is active and has no active head or acting head.`, link: deptLink(d.id) })));

        const leadUserIds = [...new Set(teams.filter((t) => t.status === 'ACTIVE' && t.leadUserId).map((t) => t.leadUserId!))];
        const activeLeadUsers = new Set(leadUserIds.length ? ((await CompanyMember.find({ companyId: company, userId: { $in: leadUserIds.map(oid) }, status: 'ACTIVE' }, 'userId', { lean: true })) as any[]).map((m) => String(m.userId)) : []);
        const actingLead = new Set((actingRows as any[]).filter((d) => d.type === 'ACTING_TEAM_LEAD' && d.teamId).map((d) => String(d.teamId)));
        const leadless = teams.filter((t) => t.status === 'ACTIVE' && !(t.leadUserId && activeLeadUsers.has(t.leadUserId)) && !actingLead.has(t.id));
        set('TEAM_WITHOUT_LEAD', leadless.length, leadless.map((t) => ({ unit: teamUnit(t.id), people: [], explanation: t.leadUserId ? `${t.name}'s lead is not an active employee of the company.` : `${t.name} has no team lead.`, link: teamLink(t.id) })));

        set('DUPLICATE_ACTIVE_HEAD', dupHeads.length, (dupHeads as any[]).map((d) => ({ unit: deptUnit(String(d._id)), people: d.people.map(person), explanation: `${deptName(d._id) ?? 'This department'} has ${d.n} active heads; one is expected.`, link: deptLink(String(d._id)) })));

        const leadRecordsByTeam = new Map<string, any[]>();
        for (const r of teamLeadRecords as any[]) leadRecordsByTeam.set(String(r.teamId), [...(leadRecordsByTeam.get(String(r.teamId)) ?? []), r]);
        const dupLeads = [...leadRecordsByTeam.entries()].filter(([, rs]) => rs.length > 1);
        set('DUPLICATE_ACTIVE_TEAM_LEAD', dupLeads.length, dupLeads.map(([id, rs]) => ({ unit: teamUnit(id), people: rs.map((r) => person(r.companyMemberId)), explanation: `${teamById.get(id)?.name ?? 'This team'} has ${rs.length} active lead records.`, link: teamLink(id) })));
        // Only teams managed through the organization screens carry position records.
        const mismatch = [...leadRecordsByTeam.entries()].filter(([id, rs]) => rs.length === 1 && teamById.get(id) && teamById.get(id)!.status !== 'ARCHIVED' && teamById.get(id)!.leadUserId !== String(rs[0].userId));
        set('TEAM_LEAD_RECORD_MISMATCH', mismatch.length, mismatch.map(([id, rs]) => ({ unit: teamUnit(id), people: [person(rs[0].companyMemberId)], explanation: `${teamById.get(id)?.name ?? 'This team'}'s lead in the team record is not the person recorded in the lead position.`, link: teamLink(id) })));

        // ── Memberships ─────────────────────────────────────────────────────────
        set('DUPLICATE_ACTIVE_PRIMARY', dupPrimary.length, (dupPrimary as any[]).map((d) => ({ unit: { kind: 'EMPLOYEE', id: String(d._id), name: people.get(String(d._id))?.name ?? null }, people: [person(d._id)], explanation: `Primary in ${d.departments.map((x: any) => deptName(x) ?? 'a department').join(', ')}; one primary is expected.`, link: { screen: 'MEMBER_ORGANIZATION', id: String(d._id) } })));
        set('EMPLOYEE_WITHOUT_PRIMARY', pf.count, pf.sample.map((s) => ({ unit: { kind: 'EMPLOYEE', id: String(s._id), name: people.get(String(s._id))?.name ?? null }, people: [person(s._id)], explanation: 'Has active department memberships, none of them primary.', link: { screen: 'MEMBER_ORGANIZATION', id: String(s._id) } })));
        set('EMPLOYEE_WITHOUT_DEPARTMENT', nd.count, nd.sample.map((s) => ({ unit: { kind: 'EMPLOYEE', id: String(s._id), name: people.get(String(s._id))?.name ?? null }, people: [person(s._id)], explanation: 'Active employee without any active department membership.', link: { screen: 'MEMBER_ORGANIZATION', id: String(s._id) } })));

        const foreignMembership = om.sample.filter((r) => r.cmCompany && String(r.cmCompany) !== companyId);
        const orphanMembership = om.sample.filter((r) => !(r.cmCompany && String(r.cmCompany) !== companyId));
        set('ORPHANED_DEPARTMENT_MEMBERSHIP', om.count - foreignMembership.length, orphanMembership.map((r) => {
            const missingDept = !depts.byId.has(String(r.departmentId)) || depts.byId.get(String(r.departmentId))!.status === 'ARCHIVED';
            return {
                unit: deptUnit(String(r.departmentId)), people: r.cmCompany ? [person(r.companyMemberId)] : [],
                explanation: missingDept ? 'Active membership in a department that is archived or no longer exists.' : !r.cmCompany ? 'Active membership of an employee record that no longer exists.' : 'Active membership of an employee who is not active in the company.',
                link: r.cmCompany ? { screen: 'MEMBER_ORGANIZATION', id: String(r.companyMemberId) } : { screen: 'DEPARTMENTS' },
            };
        }));

        const liveTeamIds = new Set(teams.filter((t) => t.status !== 'ARCHIVED').map((t) => t.id));
        const orphanTeamPositions = tp.sample.filter((r) => !liveTeamIds.has(String(r.teamId)));
        const inactiveTeamLeaders = tp.sample.filter((r) => liveTeamIds.has(String(r.teamId)));
        const orphanTeamCount = (await TeamMembership.countDocuments({ companyId: company, status: 'ACTIVE', teamId: { $nin: [...liveTeamIds].map(oid) } }));
        set('ORPHANED_TEAM_MEMBERSHIP', orphanTeamCount, orphanTeamPositions.map((r) => ({ unit: { kind: 'TEAM', id: String(r.teamId), name: teamById.get(String(r.teamId))?.name ?? null }, people: [person(r.companyMemberId)], explanation: 'Active team position in a team that is archived or no longer exists.', link: { screen: 'TEAMS' } })));

        // ── Positions held by people who are not active ────────────────────────
        const inactiveHeads = (headRows as any[]).filter((h) => String(h.cmCompany) === companyId && h.cmStatus !== 'ACTIVE');
        set('INACTIVE_EMPLOYEE_IN_POSITION', inactiveHeads.length + (tp.count - orphanTeamCount), [
            ...inactiveHeads.map((h) => ({ unit: deptUnit(String(h.departmentId)), people: [person(h.companyMemberId)], explanation: `${h.organizationalPosition === 'HEAD' ? 'Head' : 'Assistant head'} whose employee record is ${String(h.cmStatus ?? 'missing').toLowerCase()}.`, link: deptLink(String(h.departmentId)) })),
            ...inactiveTeamLeaders.map((r) => ({ unit: teamUnit(String(r.teamId)), people: [person(r.companyMemberId)], explanation: `${r.position === 'TEAM_LEAD' ? 'Team lead' : 'Operator'} whose employee record is ${String(r.cmStatus ?? 'missing').toLowerCase()}.`, link: teamLink(String(r.teamId)) })),
        ]);

        set('INVALID_REPORTING_RELATIONSHIP', rr.count, rr.sample.map((r) => ({ unit: teamUnit(String(r.teamId)), people: [person(r.companyMemberId)], explanation: 'Reports to someone who is not an active lead or operator of this team.', link: teamLink(String(r.teamId)) })));

        // ── Structure ───────────────────────────────────────────────────────────
        const unmapped = teams.filter((t) => t.status !== 'ARCHIVED' && !t.departmentId);
        set('UNMAPPED_TEAM', unmapped.length, unmapped.map((t) => ({ unit: teamUnit(t.id), people: [], explanation: `${t.name} belongs to no department.`, link: { screen: 'TEAM_MAPPING', id: t.id } })));
        const inInactive = teams.filter((t) => t.status === 'ACTIVE' && t.departmentId && depts.byId.has(t.departmentId) && depts.byId.get(t.departmentId)!.status !== 'ACTIVE');
        set('TEAM_IN_INACTIVE_DEPARTMENT', inInactive.length, inInactive.map((t) => ({ unit: teamUnit(t.id), people: [], explanation: `${t.name} is active in ${deptName(t.departmentId) ?? 'a department'}, which is ${depts.byId.get(t.departmentId!)!.status.toLowerCase()}.`, link: teamLink(t.id) })));

        const loops = this.cycles(depts.list);
        set('CIRCULAR_HIERARCHY', loops.length, loops.map((ids) => ({ unit: deptUnit(ids[0]), people: [], explanation: `Parent loop: ${ids.map((id) => deptName(id) ?? 'Department').join(' \u2192 ')} \u2192 back to the first.`, link: deptLink(ids[0]) })));

        const foreignTeams = teams.filter((t) => t.departmentId && !depts.byId.has(t.departmentId));
        // A team's department id that is not one of this company's departments: belongs to another company or is gone.
        set('INCONSISTENT_COMPANY_REFERENCE', foreignMembership.length + foreignTeams.length, [
            ...foreignMembership.map((r) => ({ unit: deptUnit(String(r.departmentId)), people: [], explanation: 'A department membership names an employee record of another company.', link: { screen: 'DEPARTMENTS' } as HealthLink })),
            ...foreignTeams.map((t) => ({ unit: teamUnit(t.id), people: [], explanation: `${t.name} names a department that is not one of this company\u2019s departments.`, link: { screen: 'TEAM_MAPPING', id: t.id } as HealthLink })),
        ]);

        // ── Delegations ─────────────────────────────────────────────────────────
        const stale = (delegations as any[]).filter((d) => d.status === 'ACTIVE' && new Date(d.endAt) <= now);
        set('EXPIRED_DELEGATION_NOT_CLOSED', stale.length, stale.map((d) => ({ unit: { kind: 'DELEGATION', id: String(d._id), name: null }, people: [person(d.sourceCompanyMemberId), person(d.delegateCompanyMemberId)], explanation: `Ended ${new Date(d.endAt).toISOString()} and is still marked active.`, link: { screen: 'DELEGATION', id: String(d._id) } })));
        const invalid = (delegations as any[]).filter((d) => !(d.status === 'ACTIVE' && new Date(d.endAt) <= now) && (status(d.sourceCompanyMemberId) !== 'ACTIVE' || status(d.delegateCompanyMemberId) !== 'ACTIVE'));
        set('INVALID_DELEGATION_PARTICIPANT', invalid.length, invalid.map((d) => ({ unit: { kind: 'DELEGATION', id: String(d._id), name: null }, people: [person(d.sourceCompanyMemberId), person(d.delegateCompanyMemberId)], explanation: status(d.delegateCompanyMemberId) !== 'ACTIVE' ? 'The delegate is no longer an active employee.' : 'The person whose authority is delegated is no longer an active employee.', link: { screen: 'DELEGATION', id: String(d._id) } })));

        // ── Approvals ───────────────────────────────────────────────────────────
        const rc = (requestCounts as any[])[0] ?? {};
        const req = (requestRows as any[]);
        const reqItem = (r: any, explanation: string) => ({ unit: { kind: 'REQUEST' as const, id: String(r._id), name: `${r.number} \u00b7 ${r.title}` }, people: [], explanation, link: { screen: 'REQUEST' as const, id: String(r._id) } });
        set('OVERDUE_APPROVAL', rc.overdue ?? 0, req.filter((r) => OPEN_STATUSES.includes(r.status)).map((r) => reqItem(r, `Due ${new Date(r.dueAt).toISOString()}, still waiting for approvers.`)));
        set('APPROVAL_EXECUTION_FAILED', rc.failed ?? 0, req.filter((r) => r.status === 'EXECUTION_FAILED').map((r) => reqItem(r, 'Approved, but the change could not be applied.')));
        set('APPROVAL_NEEDS_REVIEW', rc.review ?? 0, req.filter((r) => r.status === 'NEEDS_REVIEW').map((r) => reqItem(r, 'Waiting for an administrator: a conflict, or no eligible approver.')));

        // ── Permission policies ────────────────────────────────────────────────
        const draftCount = await OrgPermissionPolicy.countDocuments({ companyId: company, status: 'DRAFT' });
        const policyUnit = (p: any): HealthUnit => ({ kind: 'POLICY', id: String(p._id), name: p.targetType === 'COMPANY' ? 'Company policy' : p.targetType === 'TEAM' ? `Team: ${teamById.get(String(p.targetId))?.name ?? 'unknown team'}` : p.targetType === 'ORGANIZATION_POSITION' ? `Position: ${p.position ?? ''}` : `Department: ${deptName(p.targetId) ?? 'unknown department'}` });
        set('UNPUBLISHED_PERMISSION_DRAFT', draftCount, (drafts as any[]).map((p) => ({ unit: policyUnit(p), people: [], explanation: `Draft last saved ${new Date(p.updatedAt).toISOString()}; it has no effect until published.`, link: { screen: 'PERMISSIONS', id: p.targetKey } })));
        const orphanPolicies = (published as any[]).filter((p) => {
            if (p.targetType === 'TEAM') return !liveTeamIds.has(String(p.targetId));
            if (p.targetType === 'DEPARTMENT' || p.targetType === 'SUB_DEPARTMENT') return !depts.byId.has(String(p.targetId)) || depts.byId.get(String(p.targetId))!.status === 'ARCHIVED';
            if (p.targetType === 'ORGANIZATION_POSITION' && p.targetId) return !depts.byId.has(String(p.targetId)) && !liveTeamIds.has(String(p.targetId));
            return false;
        });
        set('ORPHANED_PERMISSION_POLICY', orphanPolicies.length, orphanPolicies.map((p) => ({ unit: policyUnit(p), people: [], explanation: 'Published for a unit that is archived or no longer exists.', link: { screen: 'PERMISSIONS', id: p.targetKey } })));
        const unsupported = (published as any[]).map((p) => ({ p, keys: (p.rules ?? []).map((r: any) => r.permission).filter((k: string) => !isOrgEditable(k)) })).filter((x) => x.keys.length);
        set('UNSUPPORTED_POLICY_RULE', unsupported.length, unsupported.map(({ p, keys }) => ({ unit: policyUnit(p), people: [], explanation: `Rules the organization layer does not enforce: ${keys.join(', ')}. They are ignored.`, link: { screen: 'PERMISSIONS', id: p.targetKey } })));

        return out;
    }

    /** Departments in a parent loop (each loop once). */
    static cycles(list: Array<{ id: string; parentId: string | null }>): string[][] {
        const parent = new Map(list.map((d) => [d.id, d.parentId]));
        const done = new Set<string>();
        const loops: string[][] = [];
        for (const d of list) {
            const path: string[] = [];
            const index = new Map<string, number>();
            let cur: string | null = d.id;
            while (cur && parent.has(cur) && !done.has(cur) && !index.has(cur)) { index.set(cur, path.length); path.push(cur); cur = parent.get(cur) ?? null; }
            if (cur && index.has(cur)) loops.push(path.slice(index.get(cur)!));
            for (const p of path) done.add(p);
        }
        return loops;
    }

    /** Names and statuses of employees of THIS company (others never named). */
    private static async names(companyId: string, companyMemberIds: string[]): Promise<Map<string, { name: string | null; status: string; userId: string | null }>> {
        if (!companyMemberIds.length) return new Map();
        const members: any[] = await CompanyMember.find({ _id: { $in: companyMemberIds.map(oid) }, companyId: oid(companyId) }, 'userId status', { lean: true });
        const users: any[] = await User.find({ _id: { $in: members.map((m) => m.userId).filter(Boolean) } }, 'name', { lean: true });
        const nameOf = new Map(users.map((u) => [String(u._id), u.name ?? null]));
        return new Map(members.map((m) => [String(m._id), { name: nameOf.get(String(m.userId)) ?? null, status: m.status ?? 'ACTIVE', userId: m.userId ? String(m.userId) : null }]));
    }
}
