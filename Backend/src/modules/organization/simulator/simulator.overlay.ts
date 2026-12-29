/**
 * Hypothetical organizational paths (ORG 11A). Pure functions: they take the person's REAL paths
 * (OrgPermissionEngine.paths, read only) and return NEW arrays describing the scenario. Inputs are
 * never mutated, nothing is cached or stored. The paths have exactly the shape buildPaths() gives
 * authorization, so the existing resolver decides on them unchanged.
 *
 * Semantics follow the real services:
 *  - department paths: one per ACTIVE membership (PRIMARY / SECONDARY), position HEAD / ASSISTANT_HEAD / MEMBER;
 *  - team paths: one per ACTIVE team, position TEAM_LEAD / TEAM_OPERATOR / MEMBER, measured from the team's department;
 *  - ending or suspending a department membership removes its path and the department-derived
 *    access of the person's teams in that department (ORG 7E: departmentAccess = false);
 *  - a delegated path is the source's path limited to the delegated permissions (delegation-paths.ts).
 */
import { departmentChain, type DepartmentNodeLite } from '../permissions/org-permission-resolver';
import type { OrgPath, OrgPosition } from '../permissions/org-permission.types';
import type { SimulationChange } from './simulator.types';

export interface OverlayFacts {
    tree: Map<string, DepartmentNodeLite>;
    /** Team id → its department id (null: a team without department). Only ACTIVE teams. */
    teamDepartment: Map<string, string | null>;
}

export interface OverlayNote { change: number; code: string; message: string }

const DEPARTMENT_POSITIONS = new Set(['HEAD', 'ASSISTANT_HEAD', 'MEMBER']);
const TEAM_POSITIONS = new Set(['TEAM_LEAD', 'TEAM_OPERATOR', 'MEMBER']);

const leaf = (p: OrgPath) => p.departmentChain[p.departmentChain.length - 1] ?? null;
const own = (p: OrgPath) => !p.delegation;

export class OverlayError extends Error {
    constructor(public code: string, message: string) { super(message); }
}

function chainOrFail(facts: OverlayFacts, departmentId: string): string[] {
    const chain = departmentChain(departmentId, facts.tree, true);
    if (!chain) throw new OverlayError('DEPARTMENT_NOT_ACTIVE', 'The department, or one of its parents, is not active.');
    return chain;
}
function teamChain(facts: OverlayFacts, teamId: string): string[] {
    if (!facts.teamDepartment.has(teamId)) throw new OverlayError('TEAM_NOT_ACTIVE', 'The team is not active.');
    const dept = facts.teamDepartment.get(teamId) ?? null;
    return dept ? departmentChain(dept, facts.tree, true) ?? [] : [];
}

/** Ends (or suspends) a department membership: its path goes, teams there lose department-derived access. */
function dropDepartment(paths: OrgPath[], departmentId: string): OrgPath[] {
    return paths
        .filter((p) => !(own(p) && p.kind === 'DEPARTMENT' && leaf(p) === departmentId))
        .map((p) => (own(p) && p.kind === 'TEAM' && leaf(p) === departmentId ? { ...p, departmentAccess: false } : p));
}

function addDepartment(paths: OrgPath[], facts: OverlayFacts, departmentId: string, primary: boolean, position: OrgPosition): OrgPath[] {
    const chain = chainOrFail(facts, departmentId);
    let out = paths.filter((p) => !(own(p) && p.kind === 'DEPARTMENT' && leaf(p) === departmentId));
    if (primary) out = out.map((p) => (own(p) && p.kind === 'DEPARTMENT' && p.membership === 'PRIMARY' ? { ...p, membership: 'SECONDARY' as const } : p));
    // Teams in that department regain department-derived access.
    out = out.map((p) => (own(p) && p.kind === 'TEAM' && leaf(p) === departmentId && p.departmentAccess === false ? { ...p, departmentAccess: true } : p));
    return [...out, { kind: 'DEPARTMENT', departmentChain: chain, teamId: null, position, membership: primary ? 'PRIMARY' : 'SECONDARY' }];
}

/**
 * Applies the scenario's organizational changes (not POLICY / INDIVIDUAL / delegation changes,
 * which the service applies to the policy set, the overrides and the delegated paths).
 */
export function applyOrganizationChanges(realPaths: OrgPath[], changes: SimulationChange[], facts: OverlayFacts): { paths: OrgPath[]; notes: OverlayNote[] } {
    let paths = realPaths.map((p) => ({ ...p, departmentChain: [...p.departmentChain] }));
    const notes: OverlayNote[] = [];
    changes.forEach((c, i) => {
        const note = (code: string, message: string) => notes.push({ change: i, code, message });
        switch (c.kind) {
            case 'CHANGE_POSITION':
            case 'REPLACE_LEADER': {
                const position = c.position as OrgPosition;
                if (c.unit.kind === 'DEPARTMENT') {
                    if (!DEPARTMENT_POSITIONS.has(position)) throw new OverlayError('POSITION_NOT_VALID', 'This position does not exist in a department.');
                    const has = paths.some((p) => own(p) && p.kind === 'DEPARTMENT' && leaf(p) === c.unit.id);
                    if (!has) {
                        note('ADDED_MEMBERSHIP', 'The person is not a member of this department: the simulation adds a secondary membership with this position.');
                        paths = addDepartment(paths, facts, c.unit.id, false, position);
                    } else {
                        paths = paths.map((p) => (own(p) && p.kind === 'DEPARTMENT' && leaf(p) === c.unit.id ? { ...p, position } : p));
                    }
                } else {
                    if (!TEAM_POSITIONS.has(position)) throw new OverlayError('POSITION_NOT_VALID', 'This position does not exist in a team.');
                    const chain = teamChain(facts, c.unit.id);
                    const has = paths.some((p) => own(p) && p.kind === 'TEAM' && p.teamId === c.unit.id);
                    if (!has) {
                        note('ADDED_TEAM', 'The person is not in this team: the simulation adds them with this position.');
                        paths = [...paths, { kind: 'TEAM', departmentChain: chain, teamId: c.unit.id, position }];
                    } else {
                        paths = paths.map((p) => (own(p) && p.kind === 'TEAM' && p.teamId === c.unit.id ? { ...p, position } : p));
                    }
                }
                return;
            }
            case 'ADD_MEMBERSHIP': {
                const position = (c.position ?? 'MEMBER') as OrgPosition;
                if (!DEPARTMENT_POSITIONS.has(position)) throw new OverlayError('POSITION_NOT_VALID', 'This position does not exist in a department.');
                if (paths.some((p) => own(p) && p.kind === 'DEPARTMENT' && leaf(p) === c.departmentId)) note('ALREADY_MEMBER', 'Already a member of this department: the membership is replaced in the simulation.');
                paths = addDepartment(paths, facts, c.departmentId, c.primary, position);
                return;
            }
            case 'REMOVE_MEMBERSHIP':
            case 'SUSPEND_MEMBERSHIP': {
                if (!paths.some((p) => own(p) && p.kind === 'DEPARTMENT' && leaf(p) === c.departmentId)) note('NOT_A_MEMBER', 'The person has no active membership in this department.');
                if (paths.some((p) => own(p) && p.kind === 'DEPARTMENT' && leaf(p) === c.departmentId && p.membership === 'PRIMARY')) note('PRIMARY_REMOVED', 'This is the primary department: the person would have no primary department.');
                paths = dropDepartment(paths, c.departmentId);
                return;
            }
            case 'CHANGE_PRIMARY': {
                const current = paths.find((p) => own(p) && p.kind === 'DEPARTMENT' && p.membership === 'PRIMARY');
                if (current && leaf(current) === c.departmentId) { note('ALREADY_PRIMARY', 'This is already the primary department.'); return; }
                if (current && c.previousPrimary === 'END') paths = dropDepartment(paths, leaf(current)!);
                const existing = paths.find((p) => own(p) && p.kind === 'DEPARTMENT' && leaf(p) === c.departmentId);
                paths = addDepartment(paths, facts, c.departmentId, true, (existing?.position ?? 'MEMBER') as OrgPosition);
                return;
            }
            case 'DEPARTMENT_TRANSFER': {
                const from = paths.find((p) => own(p) && p.kind === 'DEPARTMENT' && leaf(p) === c.fromDepartmentId);
                if (!from) note('NOT_A_MEMBER', 'The person is not a member of the source department: only the destination is added.');
                const primary = from ? from.membership === 'PRIMARY' : !paths.some((p) => own(p) && p.kind === 'DEPARTMENT' && p.membership === 'PRIMARY');
                const position = (c.position ?? (from?.position === 'HEAD' ? 'MEMBER' : from?.position) ?? 'MEMBER') as OrgPosition;
                if (from?.position === 'HEAD' && !c.position) note('HEAD_NOT_CARRIED', 'A head position is not carried to another department; the person arrives as a member.');
                paths = dropDepartment(paths, c.fromDepartmentId);
                paths = addDepartment(paths, facts, c.toDepartmentId, primary, position);
                return;
            }
            case 'TEAM_TRANSFER': {
                const chain = chainOrFail(facts, c.toDepartmentId);
                if (!paths.some((p) => own(p) && p.kind === 'TEAM' && p.teamId === c.teamId)) note('NOT_IN_TEAM', 'The person is not in this team: moving the team does not change their access.');
                paths = paths.map((p) => (own(p) && p.kind === 'TEAM' && p.teamId === c.teamId ? { ...p, departmentChain: chain, departmentAccess: undefined } : p));
                return;
            }
            case 'JOIN_TEAM': {
                const position = c.position as OrgPosition;
                if (!TEAM_POSITIONS.has(position)) throw new OverlayError('POSITION_NOT_VALID', 'This position does not exist in a team.');
                const chain = teamChain(facts, c.teamId);
                paths = [...paths.filter((p) => !(own(p) && p.kind === 'TEAM' && p.teamId === c.teamId)), { kind: 'TEAM', departmentChain: chain, teamId: c.teamId, position }];
                return;
            }
            case 'LEAVE_TEAM': {
                if (!paths.some((p) => own(p) && p.kind === 'TEAM' && p.teamId === c.teamId)) note('NOT_IN_TEAM', 'The person is not in this team.');
                paths = paths.filter((p) => !(own(p) && p.kind === 'TEAM' && p.teamId === c.teamId));
                return;
            }
            default:
                return; // POLICY, INDIVIDUAL, DELEGATION, END_DELEGATION: applied by the service.
        }
    });
    return { paths, notes };
}

/** The outgoing leader's paths after a REPLACE_LEADER change (they lose the position). */
export function outgoingLeaderPaths(realPaths: OrgPath[], unit: { kind: 'DEPARTMENT' | 'TEAM'; id: string }, newPosition: OrgPosition = 'MEMBER'): OrgPath[] {
    return realPaths.map((p) => {
        if (!own(p)) return p;
        if (unit.kind === 'DEPARTMENT' && p.kind === 'DEPARTMENT' && leaf(p) === unit.id && p.position === 'HEAD') return { ...p, position: newPosition };
        if (unit.kind === 'TEAM' && p.kind === 'TEAM' && p.teamId === unit.id && p.position === 'TEAM_LEAD') return { ...p, position: newPosition };
        return p;
    });
}

/** Removes the delegated paths of one delegation (expiration / revocation). */
export function withoutDelegation(paths: OrgPath[], delegationId: string): OrgPath[] {
    return paths.filter((p) => p.delegation?.id !== delegationId);
}

/** The person's position(s) as text, for "current / proposed position". */
export function positionsOf(paths: OrgPath[]): Array<{ kind: 'DEPARTMENT' | 'TEAM'; unitId: string | null; position: string; membership: string | null; delegated: boolean }> {
    return paths.map((p) => ({ kind: p.kind, unitId: p.kind === 'TEAM' ? p.teamId : leaf(p), position: p.position, membership: p.membership ?? null, delegated: Boolean(p.delegation) }));
}
