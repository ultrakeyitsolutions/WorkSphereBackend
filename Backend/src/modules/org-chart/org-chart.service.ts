import { Types } from 'mongoose';
import { AppError } from '../../utils/AppError';
import { Company } from '../super-admin/companies/company.model';
import CompanyMember from '../companyadmin/invitations/company-member.model';
import '../companyadmin/invitations/roles/company-role.model';
import '../companyadmin/invitations/designation/designation.model';
import { Team } from '../teams/team.model';
import { User } from '../users/user.model';
import { Task } from '../tasks/task.model';
import { ManagerAssignment } from '../manager/models/manager-assignment.model';
import { ManagerAssignmentType } from '../manager/constants/manager.constants';
import {
    OrgChart,
    OrgManager,
    OrgPerson,
    OrgPersonDetails,
    OrgSearchResult,
    OrgTeam,
    OrgTier,
    OrgWarning,
} from './org-chart.types';

/** Above this many team seats the tree is returned without member lists (loaded per team). */
const LAZY_THRESHOLD = 400;
const MAX_LOOPS_REPORTED = 5;
const SEARCH_LIMIT = 20;

interface BuiltTeam {
    id: string;
    name: string;
    code: string | null;
    leadId: string | null;
    managerIds: string[];
    memberIds: string[]; // excludes lead and managers
}

interface Snapshot {
    company: { id: string; name: string; logoUrl: string | null };
    adminId: string | null;
    admin: OrgPerson | null;
    people: Map<string, OrgPerson>;
    managerTypeIds: Set<string>;
    teams: BuiltTeam[];
    /** userId -> managerIds from active INDIVIDUAL_EMPLOYEE assignments. */
    directManagers: Map<string, string[]>;
    staleRefs: { userIds: Set<string>; teamIds: Set<string> };
}

const str = (v: unknown): string | null => (v ? String((v as any)._id ?? v) : null);
const unique = (ids: (string | null)[]): string[] => Array.from(new Set(ids.filter((x): x is string => !!x)));
const byName = (a: OrgPerson, b: OrgPerson) => a.name.localeCompare(b.name);
const titleCase = (s: string) => s.charAt(0) + s.slice(1).toLowerCase();

function toPerson(user: any, member: any | null, isActive: boolean): OrgPerson {
    return {
        id: String(user._id),
        name: user.name || user.email || 'Unknown',
        email: user.email ?? null,
        phone: user.phoneNumber ?? null,
        avatar: user.avatar ?? null,
        role: member?.roleId?.name ?? (member?.memberType ? titleCase(member.memberType) : null),
        designation: member?.designationId?.name ?? null,
        isActive,
    };
}

export class OrgChartService {
    private static async loadSnapshot(companyIdStr: string, includeInactive: boolean): Promise<Snapshot> {
        if (!Types.ObjectId.isValid(companyIdStr)) throw AppError.badRequest('Invalid company');
        const companyId = new Types.ObjectId(companyIdStr);

        const [company, members, teams, assignments] = await Promise.all([
            Company.findById(companyId).select('name logoUrl adminId').lean(),
            CompanyMember.find({ companyId })
                .select('userId roleId designationId memberType status')
                .populate('userId', 'name email phoneNumber avatar status isActive isDeleted')
                .populate('roleId', 'name')
                .populate('designationId', 'name')
                .lean(),
            Team.find({ companyId, isArchived: { $ne: true }, isActive: { $ne: false } })
                .select('name code leadId managerIds memberIds')
                .sort({ name: 1 })
                .lean(),
            ManagerAssignment.find({
                companyId,
                isActive: true,
                assignmentType: ManagerAssignmentType.INDIVIDUAL_EMPLOYEE,
                employeeId: { $ne: null },
            })
                .select('managerId employeeId')
                .lean(),
        ]);
        if (!company) throw AppError.notFound('Company not found');

        const people = new Map<string, OrgPerson>();
        const knownIds = new Set<string>(); // every non-deleted member, active or not
        const managerTypeIds = new Set<string>();
        for (const m of members as any[]) {
            const user = m.userId;
            if (!user || user.isDeleted) continue;
            const id = String(user._id);
            knownIds.add(id);
            const isActive = m.status === 'ACTIVE' && user.status === 'ACTIVE' && user.isActive !== false;
            if (!isActive && !includeInactive) continue;
            people.set(id, toPerson(user, m, isActive));
            if (m.memberType === 'MANAGER') managerTypeIds.add(id);
        }

        const adminId = str((company as any).adminId);
        let admin: OrgPerson | null = adminId ? people.get(adminId) ?? null : null;
        if (adminId && !admin) {
            const adminUser = await User.findById(adminId).select('name email phoneNumber avatar status isActive isDeleted').lean();
            if (adminUser && !(adminUser as any).isDeleted) {
                admin = toPerson(adminUser, null, (adminUser as any).status === 'ACTIVE' && (adminUser as any).isActive !== false);
            }
        }
        if (admin) {
            admin.role = admin.role ?? 'Company Admin';
            // The owner is always on the chart, even when not a CompanyMember.
            people.set(admin.id, admin);
        }

        const staleRefs = { userIds: new Set<string>(), teamIds: new Set<string>() };
        const builtTeams: BuiltTeam[] = (teams as any[]).map((t) => {
            const id = String(t._id);
            const rawLead = str(t.leadId);
            const rawManagers = unique((t.managerIds || []).map(str));
            const rawMembers = unique((t.memberIds || []).map(str));
            for (const uid of unique([rawLead, ...rawManagers, ...rawMembers])) {
                if (!knownIds.has(uid) && uid !== adminId) {
                    staleRefs.userIds.add(uid);
                    staleRefs.teamIds.add(id);
                }
            }
            const leadId = rawLead && people.has(rawLead) ? rawLead : null;
            // The team service copies the lead into managerIds; a lead is not their own manager.
            const managerIds = rawManagers.filter((m) => m !== rawLead && people.has(m));
            const memberIds = rawMembers.filter((m) => m !== rawLead && !managerIds.includes(m) && people.has(m));
            return { id, name: t.name, code: t.code ?? null, leadId, managerIds, memberIds };
        });

        const directManagers = new Map<string, string[]>();
        for (const a of assignments as any[]) {
            const managerId = str(a.managerId);
            const employeeId = str(a.employeeId);
            if (!managerId || !employeeId || !people.has(managerId) || !people.has(employeeId)) continue;
            directManagers.set(employeeId, unique([...(directManagers.get(employeeId) || []), managerId]));
        }

        return {
            company: { id: String(company._id), name: (company as any).name, logoUrl: (company as any).logoUrl ?? null },
            adminId,
            admin,
            people,
            managerTypeIds,
            teams: builtTeams,
            directManagers,
            staleRefs,
        };
    }

    private static toTeam(s: Snapshot, t: BuiltTeam, withMembers: boolean): OrgTeam {
        return {
            id: t.id,
            name: t.name,
            code: t.code,
            lead: t.leadId ? s.people.get(t.leadId)! : null,
            memberCount: t.memberIds.length + (t.leadId ? 1 : 0),
            members: withMembers ? t.memberIds.map((id) => s.people.get(id)!).sort(byName) : null,
            managerIds: t.managerIds,
        };
    }

    /**
     * managerId -> teams they manage. Includes MANAGER-type members that have no team yet.
     * An admin who manages a team directly is listed as a manager too, so the team is never orphaned.
     */
    private static managerTeams(s: Snapshot): Map<string, BuiltTeam[]> {
        const map = new Map<string, BuiltTeam[]>();
        for (const t of s.teams) {
            for (const m of t.managerIds) map.set(m, [...(map.get(m) || []), t]);
        }
        for (const id of s.managerTypeIds) {
            if (id !== s.adminId && s.people.has(id) && !map.has(id)) map.set(id, []);
        }
        return map;
    }

    private static tierOf(s: Snapshot, id: string, managers: Map<string, BuiltTeam[]>): OrgTier {
        if (id === s.adminId) return 'ADMIN';
        if (managers.has(id)) return 'MANAGER';
        if (s.teams.some((t) => t.leadId === id)) return 'LEAD';
        return 'MEMBER';
    }

    /** Reporting edges: manager -> lead/members of their teams, plus direct employee assignments. */
    private static findLoops(s: Snapshot): string[][] {
        const edges = new Map<string, Set<string>>();
        const add = (from: string, to: string) => {
            if (from === to) return;
            if (!edges.has(from)) edges.set(from, new Set());
            edges.get(from)!.add(to);
        };
        for (const t of s.teams) {
            const reports = unique([t.leadId, ...t.memberIds]);
            for (const m of t.managerIds) for (const r of reports) add(m, r);
            if (t.leadId) for (const r of t.memberIds) add(t.leadId, r);
        }
        for (const [employee, mgrs] of s.directManagers) for (const m of mgrs) add(m, employee);

        const loops: string[][] = [];
        const seen = new Set<string>();
        const color = new Map<string, 0 | 1 | 2>(); // 0 new, 1 on stack, 2 done
        for (const start of edges.keys()) {
            if (color.get(start)) continue;
            const stack: { node: string; next: string[] }[] = [{ node: start, next: [...(edges.get(start) || [])] }];
            const path: string[] = [start];
            color.set(start, 1);
            while (stack.length && loops.length < MAX_LOOPS_REPORTED) {
                const top = stack[stack.length - 1];
                const child = top.next.pop();
                if (child === undefined) {
                    color.set(top.node, 2);
                    stack.pop();
                    path.pop();
                    continue;
                }
                const c = color.get(child) || 0;
                if (c === 1) {
                    const cycle = path.slice(path.indexOf(child));
                    const key = [...cycle].sort().join('|');
                    if (!seen.has(key)) {
                        seen.add(key);
                        loops.push([...cycle, child]);
                    }
                } else if (c === 0) {
                    color.set(child, 1);
                    path.push(child);
                    stack.push({ node: child, next: [...(edges.get(child) || [])] });
                }
            }
        }
        return loops;
    }

    private static buildWarnings(s: Snapshot, unmanagedTeams: BuiltTeam[]): OrgWarning[] {
        const warnings: OrgWarning[] = [];
        const name = (id: string) => s.people.get(id)?.name || 'Unknown';

        for (const loop of this.findLoops(s)) {
            warnings.push({ type: 'LOOP', message: `Reporting loop: ${loop.map(name).join(' → ')}`, userIds: unique(loop) });
        }

        const seats = new Map<string, number>();
        for (const t of s.teams) for (const id of unique([t.leadId, ...t.memberIds])) seats.set(id, (seats.get(id) || 0) + 1);
        const multi = [...seats].filter(([, n]) => n > 1).map(([id]) => id);
        if (multi.length) warnings.push({ type: 'MULTI_TEAM', message: `${multi.length} people are in more than one team`, userIds: multi });

        const multiManager = s.teams.filter((t) => t.managerIds.length > 1);
        if (multiManager.length) {
            warnings.push({
                type: 'MULTI_MANAGER_TEAM',
                message: `${multiManager.length} teams have more than one manager`,
                teamIds: multiManager.map((t) => t.id),
            });
        }

        if (unmanagedTeams.length) {
            warnings.push({
                type: 'TEAM_WITHOUT_MANAGER',
                message: `${unmanagedTeams.length} teams have no manager`,
                teamIds: unmanagedTeams.map((t) => t.id),
            });
        }

        if (s.staleRefs.userIds.size) {
            warnings.push({
                type: 'STALE_TEAM_MEMBER',
                message: `${s.staleRefs.userIds.size} removed users are still listed in teams`,
                teamIds: [...s.staleRefs.teamIds],
            });
        }
        return warnings;
    }

    static async getTree(companyId: string, opts: { includeInactive: boolean; lazy?: boolean }): Promise<OrgChart> {
        const s = await this.loadSnapshot(companyId, opts.includeInactive);
        const managerMap = this.managerTeams(s);
        const seatCount = s.teams.reduce((n, t) => n + t.memberIds.length + (t.leadId ? 1 : 0), 0);
        const lazy = opts.lazy ?? seatCount > LAZY_THRESHOLD;

        const managers: OrgManager[] = [...managerMap]
            .map(([id, teams]) => {
                const reach = new Set<string>();
                for (const t of teams) for (const p of unique([t.leadId, ...t.memberIds])) if (p !== id) reach.add(p);
                return {
                    person: s.people.get(id)!,
                    teamCount: teams.length,
                    memberCount: reach.size,
                    teams: teams.map((t) => this.toTeam(s, t, !lazy)),
                };
            })
            .sort((a, b) => byName(a.person, b.person));

        const placed = new Set<string>(managerMap.keys());
        if (s.adminId) placed.add(s.adminId);
        for (const t of s.teams) for (const id of unique([t.leadId, ...t.memberIds])) placed.add(id);

        const unmanagedTeams = s.teams.filter((t) => !t.managerIds.some((m) => managerMap.has(m)));
        const unassignedPeople = [...s.people.values()].filter((p) => !placed.has(p.id)).sort(byName);

        return {
            company: { ...s.company, admin: s.admin },
            stats: {
                members: [...s.people.keys()].filter((id) => id !== s.adminId).length,
                managers: managers.length,
                teams: s.teams.length,
                unassigned: unassignedPeople.length,
            },
            managers,
            unassigned: { people: unassignedPeople, teams: unmanagedTeams.map((t) => this.toTeam(s, t, !lazy)) },
            warnings: this.buildWarnings(s, unmanagedTeams),
            lazy,
            includeInactive: opts.includeInactive,
        };
    }

    static async getTeam(companyId: string, teamId: string, includeInactive: boolean): Promise<OrgTeam> {
        const s = await this.loadSnapshot(companyId, includeInactive);
        const team = s.teams.find((t) => t.id === teamId);
        if (!team) throw AppError.notFound('Team not found');
        return this.toTeam(s, team, true);
    }

    static async search(companyId: string, query: string, includeInactive: boolean): Promise<OrgSearchResult[]> {
        const q = query.trim().toLowerCase();
        if (!q) return [];
        const s = await this.loadSnapshot(companyId, includeInactive);
        const managerMap = this.managerTeams(s);
        return [...s.people.values()]
            .filter((p) => [p.name, p.email, p.designation, p.role].some((v) => v && v.toLowerCase().includes(q)))
            .sort(byName)
            .slice(0, SEARCH_LIMIT)
            .map((person) => {
                const tier = this.tierOf(s, person.id, managerMap);
                if (tier === 'ADMIN') return { person, tier, path: { managerId: null, teamId: null, unassigned: false } };
                if (tier === 'MANAGER') return { person, tier, path: { managerId: person.id, teamId: null, unassigned: false } };
                const team = s.teams.find((t) => t.leadId === person.id || t.memberIds.includes(person.id));
                if (!team) return { person, tier, path: { managerId: null, teamId: null, unassigned: true } };
                const managerId = team.managerIds.find((m) => managerMap.has(m)) ?? null;
                return { person, tier, path: { managerId, teamId: team.id, unassigned: !managerId } };
            });
    }

    static async getPerson(companyId: string, userId: string): Promise<OrgPersonDetails> {
        if (!Types.ObjectId.isValid(userId)) throw AppError.badRequest('Invalid user');
        const s = await this.loadSnapshot(companyId, true);
        const person = s.people.get(userId);
        if (!person) throw AppError.notFound('Person not found');

        const managerMap = this.managerTeams(s);
        const seatTeams = s.teams.filter((t) => t.leadId === userId || t.memberIds.includes(userId));
        const managerIds = unique([
            ...seatTeams.flatMap((t) => t.managerIds),
            ...(s.directManagers.get(userId) || []),
        ]).filter((id) => id !== userId);
        const ownTeams = managerMap.get(userId) || [];

        const openTasks = await Task.countDocuments({
            companyId: new Types.ObjectId(companyId),
            assignedToId: new Types.ObjectId(userId),
            isArchived: { $ne: true },
            completedDate: null,
        });

        return {
            person,
            tier: this.tierOf(s, userId, managerMap),
            managers: managerIds.map((id) => s.people.get(id)!).sort(byName),
            teams: [...seatTeams, ...ownTeams]
                .filter((t, i, all) => all.findIndex((x) => x.id === t.id) === i)
                .map((t) => ({ id: t.id, name: t.name })),
            openTasks,
        };
    }
}
