/**
 * ORG 12C/12E: recent organization activity, read from the existing append-only histories
 * (department history, membership events, team history, delegation events, approval events and
 * published permission policies). Nothing new is recorded for it.
 *
 * Each source is one indexed query limited to `limit` rows older than `before`; the merge keeps
 * the newest `limit`. Names are resolved with one query per kind (never per row). Only names are
 * shown: no emails, phones or account ids.
 */
import { Types } from 'mongoose';
import DepartmentHistory from '../department-history.model';
import { MembershipEvent } from '../memberships/membership-event.model';
import { TeamHistory } from '../../teams/organization/team-history.model';
import { OrgDelegationEvent } from '../delegations/delegation.model';
import { OrgApprovalEvent, OrgApprovalRequest } from '../approvals/approval.models';
import { OrgPermissionPolicy } from '../permissions/org-permission.models';
import { User } from '../../users/user.model';
import { loadDepartments, loadTeams } from './org-analytics.service';
import type { ActivityItem, ActivityKind } from './org-analytics.types';

const oid = (id: unknown) => new Types.ObjectId(String(id));
const words = (s: string) => s.toLowerCase().replace(/_/g, ' ');

const APPROVAL_SHOWN = ['SUBMITTED', 'APPROVED', 'REJECTED', 'EXECUTED', 'EXECUTION_FAILED', 'CANCELLED', 'ESCALATED', 'NEEDS_REVIEW'];
const DELEGATION_SHOWN = ['SUBMITTED', 'APPROVED', 'REJECTED', 'ACTIVATED', 'EXTENDED', 'REVOKED', 'EXPIRED', 'CANCELLED'];
const LEADERSHIP_DEPT = ['LEADER_ASSIGNED', 'LEADER_POSITION_CHANGED', 'LEADER_REMOVED', 'HEAD_REPLACED'];
const LEADERSHIP_TEAM = ['LEAD_ASSIGNED', 'LEAD_REPLACED', 'LEAD_REMOVED', 'OPERATOR_ASSIGNED', 'POSITION_CHANGED'];
const TRANSFER_TEAM = ['MEMBER_TRANSFERRED_IN', 'MEMBER_TRANSFERRED_OUT', 'MEMBER_SWAPPED', 'TEAM_TRANSFERRED'];

export interface ActivityPage { items: ActivityItem[]; nextBefore: string | null }

export class OrganizationActivityService {
    static async recent(companyId: string, options: { limit: number; before?: Date | null; kinds?: ActivityKind[] | null }): Promise<ActivityPage> {
        const company = oid(companyId);
        const limit = options.limit;
        const before = options.before ?? new Date(Date.now() + 1000);
        const want = (k: ActivityKind) => !options.kinds?.length || options.kinds.includes(k);
        const recentOf = (model: any, filter: Record<string, unknown>, fields: string, on = 'createdAt') => model
            .find({ companyId: company, [on]: { $lt: before }, ...filter }, fields, { lean: true }).sort({ [on]: -1, _id: -1 }).limit(limit);
        const none = Promise.resolve([] as any[]);

        const [dept, memb, team, deleg, appr, pol] = await Promise.all([
            want('LEADERSHIP') || want('STRUCTURE') ? recentOf(DepartmentHistory, {}, 'departmentId actorId action createdAt leadership') : none,
            want('MEMBERSHIP') ? recentOf(MembershipEvent, {}, 'departmentId companyMemberId actorId action createdAt') : none,
            want('LEADERSHIP') || want('TEAM') || want('TRANSFER') ? recentOf(TeamHistory, { action: { $ne: 'POSITIONS_SYNCED' } }, 'teamId actorId action createdAt') : none,
            want('DELEGATION') ? recentOf(OrgDelegationEvent, { action: { $in: DELEGATION_SHOWN } }, 'delegationId actorId action createdAt') : none,
            want('APPROVAL') ? recentOf(OrgApprovalEvent, { type: { $in: APPROVAL_SHOWN } }, 'requestId actorId type createdAt') : none,
            want('PERMISSION') ? recentOf(OrgPermissionPolicy, { status: { $in: ['PUBLISHED', 'ARCHIVED'] }, publishedAt: { $ne: null, $lt: before } }, 'targetType targetId position revision publishedBy publishedAt', 'publishedAt') : none,
        ]);

        const [depts, teams] = await Promise.all([loadDepartments(companyId), loadTeams(companyId)]);
        const teamName = new Map(teams.map((t) => [t.id, t.name]));
        const deptName = (id: unknown) => (id ? depts.byId.get(String(id))?.name ?? null : null);
        const actorIds = new Set<string>();
        for (const r of [...dept, ...memb, ...team, ...deleg, ...appr] as any[]) if (r.actorId) actorIds.add(String(r.actorId));
        for (const p of pol as any[]) if (p.publishedBy) actorIds.add(String(p.publishedBy));
        const requestIds = [...new Set((appr as any[]).map((e) => String(e.requestId)))];
        const [users, requests] = await Promise.all([
            actorIds.size ? User.find({ _id: { $in: [...actorIds].map(oid) } }, 'name', { lean: true }) : [],
            requestIds.length ? OrgApprovalRequest.find({ _id: { $in: requestIds.map(oid) }, companyId: company }, 'number title', { lean: true }) : [],
        ]);
        const userName = new Map((users as any[]).map((u) => [String(u._id), u.name ?? null]));
        const requestOf = new Map((requests as any[]).map((r) => [String(r._id), r]));
        const actor = (id: unknown) => (id ? { name: userName.get(String(id)) ?? null } : null);

        const items: ActivityItem[] = [];
        for (const h of dept as any[]) {
            const leadership = LEADERSHIP_DEPT.includes(h.action);
            const kind: ActivityKind = leadership ? 'LEADERSHIP' : 'STRUCTURE';
            if (!want(kind)) continue;
            const name = deptName(h.departmentId) ?? 'A department';
            items.push({
                id: `dh:${h._id}`, kind, action: h.action, at: new Date(h.createdAt).toISOString(), actor: actor(h.actorId),
                summary: leadership ? `${name}: ${words(h.action)}${h.leadership?.toPosition ? ` (${words(h.leadership.toPosition)})` : ''}` : `Department ${name} ${words(h.action)}`,
                unit: { kind: 'DEPARTMENT', id: String(h.departmentId), name: deptName(h.departmentId) },
                link: { screen: 'DEPARTMENT', id: String(h.departmentId), focus: `dept:${h.departmentId}` },
            });
        }
        for (const e of memb as any[]) {
            items.push({
                id: `me:${e._id}`, kind: 'MEMBERSHIP', action: e.action, at: new Date(e.createdAt).toISOString(), actor: actor(e.actorId),
                summary: `${deptName(e.departmentId) ?? 'A department'}: ${words(e.action)}`,
                unit: { kind: 'DEPARTMENT', id: String(e.departmentId), name: deptName(e.departmentId) },
                link: { screen: 'MEMBER_ORGANIZATION', id: String(e.companyMemberId) },
            });
        }
        for (const h of team as any[]) {
            const kind: ActivityKind = LEADERSHIP_TEAM.includes(h.action) ? 'LEADERSHIP' : TRANSFER_TEAM.includes(h.action) ? 'TRANSFER' : 'TEAM';
            if (!want(kind)) continue;
            const name = teamName.get(String(h.teamId)) ?? 'A team';
            items.push({
                id: `th:${h._id}`, kind, action: h.action, at: new Date(h.createdAt).toISOString(), actor: actor(h.actorId),
                summary: `${name}: ${words(h.action)}`,
                unit: { kind: 'TEAM', id: String(h.teamId), name: teamName.get(String(h.teamId)) ?? null },
                link: { screen: 'TEAM', id: String(h.teamId), focus: `team:${h.teamId}` },
            });
        }
        for (const e of deleg as any[]) {
            items.push({
                id: `de:${e._id}`, kind: 'DELEGATION', action: e.action, at: new Date(e.createdAt).toISOString(), actor: actor(e.actorId),
                summary: `Delegation ${words(e.action)}${e.actorId ? '' : ' (automatically)'}`,
                unit: { kind: 'DELEGATION', id: String(e.delegationId), name: null },
                link: { screen: 'DELEGATION', id: String(e.delegationId) },
            });
        }
        for (const e of appr as any[]) {
            const r = requestOf.get(String(e.requestId));
            if (!r) continue; // a request of another company is never named
            items.push({
                id: `ae:${e._id}`, kind: 'APPROVAL', action: e.type, at: new Date(e.createdAt).toISOString(), actor: actor(e.actorId),
                summary: `${r.number} ${words(e.type)}: ${r.title}`,
                unit: { kind: 'REQUEST', id: String(r._id), name: r.number },
                link: { screen: 'REQUEST', id: String(r._id) },
            });
        }
        for (const p of pol as any[]) {
            const target = p.targetType === 'COMPANY' ? 'company' : p.targetType === 'TEAM' ? (teamName.get(String(p.targetId)) ?? 'a team') : p.targetType === 'ORGANIZATION_POSITION' ? words(String(p.position ?? 'position')) : (deptName(p.targetId) ?? 'a department');
            items.push({
                id: `pp:${p._id}`, kind: 'PERMISSION', action: 'POLICY_PUBLISHED', at: new Date(p.publishedAt).toISOString(), actor: actor(p.publishedBy),
                summary: `Permission policy for ${target} published (revision ${p.revision})`,
                unit: { kind: 'POLICY', id: String(p._id), name: null },
                link: { screen: 'PERMISSIONS' },
            });
        }

        // Membership events also record the leadership change of a department history entry; keep both (different actions).
        items.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.id < b.id ? 1 : -1));
        const page = items.slice(0, limit);
        // `nextBefore`: older entries exist in at least one source when a source returned a full page.
        const full = [dept, memb, team, deleg, appr, pol].some((rows) => (rows as any[]).length === limit);
        return { items: page, nextBefore: page.length === limit || (full && page.length) ? page[page.length - 1].at : null };
    }
}
