/**
 * ORG 12.1I: ten end-to-end business workflows against the running isolated stack (real HTTP, the real
 * delegation scheduler sweep, the synthetic seed), each checked in the API responses and in MongoDB.
 * The isolated backend runs with RUN_JOBS=false, so workflow 4 runs DelegationScheduler.sweep()
 * through sweep-delegations.ts (same database and environment) once the clock has passed each boundary.
 *
 *   npm run isolated:start   (then)   npx tsx scripts/isolated/e2e.ts [--only=1,4]
 *
 * Local synthetic data only: the script refuses a database that is not on 127.0.0.1.
 */
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { MongoClient, ObjectId, type Db } from 'mongodb';
import { STATE_DIR } from './config';

const OUT_DIR = process.env.ORG_VERIFICATION_DIR ?? 'D:/Office Work/org12.1-verification';
const state = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'state.json'), 'utf8'));
const seed = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'seed.json'), 'utf8'));
if (!state.ready || !/^mongodb:\/\/127\.0\.0\.1:/.test(state.mongoUri)) throw new Error('isolated environment not ready / not local');
const API = `${state.backendUrl ?? 'http://127.0.0.1:5510'}/api`;
const A = seed.companies.A, B = seed.companies.B;
const P = seed.people as Record<string, { userId: string; companyMemberId: string; email: string; name: string }>;
const D = seed.departments as Record<string, string>;
const T = seed.teams as Record<string, string>;
const oid = (s: string) => new ObjectId(s);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A delegated path for this team in effective access, with at least one permission granted through it. */
function delegatedVia(eff: any, teamId: string): boolean {
    const paths: any[] = eff?.paths ?? [];
    const idx = paths.map((p, i) => (p.delegation && p.team?.id === teamId ? i : -1)).filter((i) => i >= 0);
    return idx.length > 0 && (eff?.permissions ?? []).some((row: any) => (row.scopes ?? []).some((g: any) => idx.includes(g.pathIndex)));
}
/** One real DelegationScheduler.sweep() on the isolated database (jobs are off in the isolated backend). */
function sweepDelegations(): string {
    const r = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', '-s', 'isolated:exec', '--', 'scripts/isolated/sweep-delegations.ts'], { encoding: 'utf8', shell: process.platform === 'win32' });
    const line = (r.stdout ?? '').split(/\r?\n/).find((l) => l.startsWith('SWEEP ')) ?? `exit ${r.status} ${(r.stderr ?? '').slice(-300)}`;
    return line;
}

let db: Db;
const tokens = new Map<string, string>();
async function login(key: string, fresh = false) {
    if (!fresh && tokens.has(key)) return tokens.get(key)!;
    const res = await fetch(`${API}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: P[key].email, password: seed.password }) });
    const body: any = await res.json().catch(() => null);
    if (!res.ok) throw Object.assign(new Error(`login ${key}: ${res.status} ${body?.message ?? ''}`), { status: res.status });
    tokens.set(key, body.data.accessToken);
    return body.data.accessToken as string;
}
async function call(key: string | { token: string }, method: string, p: string, body?: unknown) {
    const token = typeof key === 'string' ? await login(key) : key.token;
    const res = await fetch(`${API}${p.startsWith('/auth') ? '' : '/v1'}${p}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

interface Step { label: string; ok: boolean; detail?: string }
interface Workflow { id: number; title: string; steps: Step[]; status: 'PASS' | 'FAIL'; error?: string; ms: number; covers?: string }
let steps: Step[] = [];
const check = (label: string, ok: unknown, detail?: unknown) => {
    steps.push({ label, ok: !!ok, ...(detail === undefined ? {} : { detail: (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 500) }) });
    console.log(`   ${ok ? '✓' : '✗'} ${label}${!ok && detail !== undefined ? `  ${JSON.stringify(detail).slice(0, 300)}` : ''}`);
    return !!ok;
};
const coll = (n: string) => db.collection(n);

// ── helpers through the public API ──────────────────────────────────────────
async function membershipChange(actor: string, change: object) {
    const p = await call(actor, 'POST', '/organization-memberships/changes/preview', { change });
    if (p.status !== 200) return { preview: p, apply: p };
    const apply = await call(actor, 'POST', '/organization-memberships/changes', { change, basis: p.body.data.basis, confirm: true, reason: 'ORG 12.1 E2E' });
    return { preview: p, apply };
}
async function submitMembershipRequest(actor: string, change: object, reason: string) {
    const p = await call(actor, 'POST', '/organization-memberships/changes/preview', { change });
    return call(actor, 'POST', '/organization-approvals/requests', { operation: { membership: change }, basis: p.body?.data?.basis, reason });
}
const requestOf = async (id: string) => coll('orgapprovalrequests').findOne({ _id: oid(id) });
const decide = async (actor: string, id: string, decision: 'APPROVED' | 'REJECTED', reason: string) => {
    const r = await requestOf(id);
    return call(actor, 'POST', `/organization-approvals/requests/${id}/decide`, { decision, version: r?.version, reason });
};
async function publishPolicy(target: object, rules: object[]) {
    const draft = await call('admin', 'PUT', '/organization-permissions/policy/draft', { target, rules, draftVersion: null, reason: 'ORG 12.1 E2E' });
    const draftVersion = draft.body?.data?.draft?.draftVersion ?? draft.body?.data?.draftVersion ?? draft.body?.data?.policy?.draftVersion;
    const preview = await call('admin', 'POST', '/organization-permissions/policy/preview', { target });
    const companyRevision = preview.body?.data?.companyRevision ?? preview.body?.data?.basis?.companyRevision ?? draft.body?.data?.companyRevision;
    const publish = await call('admin', 'POST', '/organization-permissions/policy/publish', { target, draftVersion, companyRevision, confirm: true, reason: 'ORG 12.1 E2E' });
    return { draft, preview, publish, draftVersion, companyRevision };
}
const effective = async (userId: string) => (await call('admin', 'GET', `/organization-permissions/effective/${userId}`)).body?.data;
const finalOf = (eff: any, permission: string) => (eff?.permissions ?? []).find((p: any) => p.permission === permission);
const activeMemberships = (cm: string) => coll('departmentmemberships').find({ companyMemberId: oid(cm), status: 'ACTIVE' }).toArray();
const inTeam = (teamId: string, cm: string) => coll('teammemberships').findOne({ teamId: oid(teamId), companyMemberId: oid(cm), status: 'ACTIVE' });

// ── the ten workflows ───────────────────────────────────────────────────────
const WORKFLOWS: Array<{ id: number; title: string; covers?: string; run(): Promise<void> }> = [
    {
        id: 1, title: 'Engineering setup: sub-department, head, team, and a published team task policy that takes effect',
        async run() {
            const dep = await call('admin', 'POST', '/departments', { name: 'Data Platform E2E', parentDepartmentId: D.engineering });
            check('sub-department created under Engineering (201)', dep.status === 201, { status: dep.status, msg: dep.body?.message });
            const depId = dep.body?.data?.department?.id;
            const stored = depId && await coll('departments').findOne({ _id: oid(depId) });
            check('stored with Engineering as parent', String(stored?.parentDepartmentId) === D.engineering);
            const head = await call('admin', 'POST', `/departments/${depId}/leadership/head`, { companyMemberId: P.beOperator.companyMemberId, leadershipVersion: 0, reason: 'E2E head' });
            check('Bruno Operator assigned head (201)', head.status === 201, { status: head.status, msg: head.body?.message });
            const team = await call('admin', 'POST', '/teams/org', { name: 'Pipelines E2E', departmentId: D.engineering, subDepartmentId: depId, leadCompanyMemberId: P.beOperator.companyMemberId, memberCompanyMemberIds: [P.legacyMember.companyMemberId] });
            check('team created with lead and member (201)', team.status === 201, { status: team.status, msg: team.body?.message, issues: team.body?.data?.issues });
            const teamId = team.body?.data?.team?.id;
            check('Leo is an active member of the team', !!(teamId && await inTeam(teamId, P.legacyMember.companyMemberId)));
            const before = finalOf(await effective(P.legacyMember.userId), 'TASK_ASSIGN');
            const pub = await publishPolicy({ targetType: 'TEAM', targetId: teamId, departmentContext: depId }, [{ permission: 'TASK_ASSIGN', state: 'ALLOW', scope: 'TEAM' }]);
            check('team policy draft saved', pub.draft.status === 200 || pub.draft.status === 201, { status: pub.draft.status, msg: pub.draft.body?.message });
            check('team policy published', pub.publish.status === 200 || pub.publish.status === 201, { status: pub.publish.status, msg: pub.publish.body?.message, errors: pub.publish.body?.errors });
            const after = finalOf(await effective(P.legacyMember.userId), 'TASK_ASSIGN');
            check('Leo now holds TASK_ASSIGN through the team policy', after?.final === true && after?.organization !== 'NONE', { before: before && { final: before.final, org: before.organization }, after: after && { final: after.final, org: after.organization, scopes: after.scopes } });
            const outsider = finalOf(await effective(P.recMember.userId), 'TASK_ASSIGN');
            check('someone outside the team is not given it by this policy', !(outsider?.trail ?? []).some((t: any) => JSON.stringify(t).includes('Pipelines E2E')), outsider && { final: outsider.final, org: outsider.organization });
        },
    },
    {
        id: 2, title: 'Multi-department employee: secondary department through the two-stage approval; both contexts resolved',
        async run() {
            const change = { kind: 'ADD', companyMemberId: P.hrAssistant.companyMemberId, departments: [{ departmentId: D.marketing }] };
            const direct = await membershipChange('admin', change);
            check('the direct change asks for approval (409, workflow covers admins)', direct.apply.status === 409, { status: direct.apply.status, code: direct.apply.body?.code });
            const sub = await submitMembershipRequest('admin', change, 'Hugo supports Marketing hiring');
            check('request submitted', sub.status === 201 || sub.status === 200, { status: sub.status, msg: sub.body?.message });
            const id = sub.body?.data?.id ?? sub.body?.data?.request?.id;
            state2.multiRequest = id;
            const s1 = await decide('engHead', id, 'APPROVED', 'stage 1 ok');
            check('stage 1 approved by Erin Engineering', s1.status === 200, { status: s1.status, msg: s1.body?.message });
            check('not executed after stage 1', !(await coll('departmentmemberships').findOne({ companyMemberId: oid(P.hrAssistant.companyMemberId), departmentId: oid(D.marketing), status: 'ACTIVE' })));
        },
    },
    {
        id: 3, title: 'Transfer: an employee moves team and primary department; history and access follow',
        async run() {
            const cm = P.digitalMember.companyMemberId;
            const transfer = { kind: 'EMPLOYEE', companyMemberIds: [cm], source: { teamId: T.digital }, destination: { teamId: T.frontend, position: 'TEAM_MEMBER' }, departmentMembership: 'MOVE' };
            const p = await call('admin', 'POST', '/organization-transfers/transfers/preview', { transfer });
            check('impact preview (200, can execute)', p.status === 200 && p.body?.data?.canExecute !== false, { status: p.status, msg: p.body?.message, issues: p.body?.data?.issues?.slice?.(0, 3) });
            const t = await call('admin', 'POST', '/organization-transfers/transfers', { transfer, basis: p.body?.data?.basis, confirm: true, reason: 'Joins the web squad' });
            check('transfer carried out (201)', t.status === 201 || t.status === 200, { status: t.status, msg: t.body?.message });
            check('now in the Frontend Team', !!(await inTeam(T.frontend, cm)));
            check('no longer in the Digital Marketing Team', !(await inTeam(T.digital, cm)));
            const primary = (await activeMemberships(cm)).find((m) => m.isPrimary);
            check('primary department moved to Engineering', String(primary?.departmentId) === D.engineering, primary && String(primary.departmentId));
            const eff = await effective(P.digitalMember.userId);
            check('effective access resolves the new team', (eff?.paths ?? []).some((x: any) => x.team?.name === 'Frontend Team'), (eff?.paths ?? []).map((x: any) => x.team?.name ?? x.department?.name));
            const hist = await call('admin', 'GET', `/organization-transfers/history?companyMemberId=${cm}`);
            check('the transfer is in the history with its reason', hist.status === 200 && JSON.stringify(hist.body).includes('Joins the web squad'), hist.status);
            const r2 = await call('admin', 'POST', '/organization-transfers/transfers', { transfer, basis: p.body?.data?.basis, confirm: true, reason: 'again' });
            check('replaying the same preview basis is refused (stale)', r2.status >= 400, r2.status);
        },
    },
    {
        id: 4, title: 'Timed delegation: scheduled → active by the scheduler → one revoked, one expires; access follows',
        async run() {
            const now = Date.now();
            const mk = (team: string, source: string, delegate: string, endInMs: number) => ({
                type: 'ACTING_TEAM_LEAD', teamId: team, sourceCompanyMemberId: P[source].companyMemberId, delegateCompanyMemberId: P[delegate].companyMemberId,
                permissions: [], startAt: new Date(now + 20_000).toISOString(), endAt: new Date(now + endInMs).toISOString(), reason: 'ORG 12.1 E2E cover',
            });
            const perms = (await call('admin', 'GET', '/organization-delegations/delegable-permissions')).body?.data;
            const keys: string[] = (perms?.items ?? perms ?? []).map((p: any) => p.key ?? p.permission).filter(Boolean);
            const toRevoke = { ...mk(T.mobile, 'mobileLead', 'beMember', 30 * 60_000), permissions: keys.slice(0, 2) };
            const toExpire = { ...mk(T.recruitment, 'recLead', 'recMember', 150_000), permissions: keys.slice(0, 2) };
            const c1 = await call('admin', 'POST', '/organization-delegations', { delegation: toRevoke });
            const c2 = await call('admin', 'POST', '/organization-delegations', { delegation: toExpire });
            check('both delegations created', [200, 201].includes(c1.status) && [200, 201].includes(c2.status), { a: [c1.status, c1.body?.message, c1.body?.data?.issues], b: [c2.status, c2.body?.message, c2.body?.data?.issues] });
            const id1 = c1.body?.data?.delegation?.id ?? c1.body?.data?.id, id2 = c2.body?.data?.delegation?.id ?? c2.body?.data?.id;
            const s = (id: string) => coll('orgdelegations').findOne({ _id: oid(id) });
            check('both are SCHEDULED before their start', (await s(id1))?.status === 'SCHEDULED' && (await s(id2))?.status === 'SCHEDULED', [(await s(id1))?.status, (await s(id2))?.status]);
            const early = sweepDelegations();
            check('a sweep before the start time leaves both SCHEDULED', (await s(id1))?.status === 'SCHEDULED' && (await s(id2))?.status === 'SCHEDULED', early);
            await sleep(Math.max(0, now + 21_000 - Date.now()));
            const swept = sweepDelegations();
            const act = [(await s(id1))?.status, (await s(id2))?.status];
            check(`the scheduler sweep after the start time activated both (${swept})`, act.every((x) => x === 'ACTIVE'), act);
            const acting = await call('admin', 'GET', '/organization-delegations/acting');
            check('Bianca and Raj are listed as acting team leads', JSON.stringify(acting.body).includes('Bianca Backend') && JSON.stringify(acting.body).includes('Raj Recruiter'));
            const effB = await effective(P.beMember.userId);
            check('Bianca has a delegated path for the Mobile Team, and a delegated permission is granted through it', delegatedVia(effB, T.mobile), (effB?.paths ?? []).map((x: any) => x.kind));
            const d1 = await s(id1);
            const rv = await call('admin', 'POST', `/organization-delegations/${id1}/revoke`, { version: d1?.version, reason: 'Mila is back early' });
            check('revoked (200)', rv.status === 200, { status: rv.status, msg: rv.body?.message });
            check('revoked delegation is REVOKED', (await s(id1))?.status === 'REVOKED');
            const effB2 = await effective(P.beMember.userId);
            check('Bianca has no delegated path any more (cache refreshed)', !delegatedVia(effB2, T.mobile), (effB2?.paths ?? []).map((x: any) => x.kind));
            const effR = await effective(P.recMember.userId);
            check('Raj (not revoked) still has his delegated path, and a delegated permission is granted through it', delegatedVia(effR, T.recruitment), (effR?.paths ?? []).map((x: any) => x.kind));
            await sleep(Math.max(0, now + 151_000 - Date.now()));
            const effR2 = await effective(P.recMember.userId);
            check('after its end time Raj has no delegated path, before any sweep (time window checked on every decision)', !delegatedVia(effR2, T.recruitment), (effR2?.paths ?? []).map((x: any) => x.kind));
            const swept2 = sweepDelegations();
            const exp = { value: (await s(id2))?.status };
            check(`the sweep after the end time marked the other one EXPIRED (${swept2})`, exp.value === 'EXPIRED', exp.value);
            const actingAfter = await call('admin', 'GET', '/organization-delegations/acting');
            check('no acting leaders remain from this workflow', !JSON.stringify(actingAfter.body).includes('Raj Recruiter') && !JSON.stringify(actingAfter.body).includes('Bianca Backend'));
            const ev = await coll('orgdelegationevents').countDocuments({ delegationId: { $in: [oid(id1), oid(id2)] } });
            check('lifecycle events are recorded', ev >= 6, ev);
        },
    },
    {
        id: 5, title: 'Multi-level approval: the final stage executes exactly once, even with two simultaneous final decisions',
        async run() {
            const id = state2.multiRequest;
            check('the workflow 2 request is waiting for stage 2', !!id && ['PARTIALLY_APPROVED', 'PENDING_APPROVAL'].includes((await requestOf(id))?.status), (await requestOf(id))?.status);
            const r = await requestOf(id);
            const body = { decision: 'APPROVED', version: r?.version, reason: 'stage 2 ok' };
            const [x, y] = await Promise.all([call('hrHead', 'POST', `/organization-approvals/requests/${id}/decide`, body), call('hrHead', 'POST', `/organization-approvals/requests/${id}/decide`, body)]);
            check('exactly one of two simultaneous final decisions succeeds', [x.status, y.status].filter((s) => s === 200).length === 1, [x.status, y.status]);
            const after = await requestOf(id);
            check('the request is approved and executed', ['APPROVED', 'EXECUTED', 'COMPLETED'].includes(after?.status), { status: after?.status, execution: after?.execution?.status });
            const rows = await coll('departmentmemberships').find({ companyMemberId: oid(P.hrAssistant.companyMemberId), departmentId: oid(D.marketing) }).toArray();
            check('exactly one Marketing membership exists (secondary)', rows.length === 1 && rows[0].isPrimary === false && rows[0].status === 'ACTIVE', rows.map((m) => ({ s: m.status, p: m.isPrimary })));
            const eff = await effective(P.hrAssistant.userId);
            const depts = (eff?.paths ?? []).filter((p: any) => p.kind === 'DEPARTMENT').map((p: any) => p.department?.name);
            check('effective access resolves both departments (Human Resources primary, Marketing secondary)', depts.includes('Human Resources') && depts.includes('Marketing'), depts);
            const retry = await call('admin', 'POST', `/organization-approvals/requests/${id}/retry`, { version: after?.version });
            const rows2 = await coll('departmentmemberships').countDocuments({ companyMemberId: oid(P.hrAssistant.companyMemberId), departmentId: oid(D.marketing) });
            check('a later retry does not execute it again', rows2 === 1, { retry: retry.status, rows: rows2 });
        },
    },
    {
        id: 6, title: 'Rejection: a rejected request is never executed; the requester sees the reason',
        async run() {
            const change = { kind: 'ADD', companyMemberId: P.mktHead.companyMemberId, departments: [{ departmentId: D.hr }] };
            const sub = await submitMembershipRequest('admin', change, 'Mia helps HR');
            const id = sub.body?.data?.id ?? sub.body?.data?.request?.id;
            check('request submitted', !!id, { status: sub.status, msg: sub.body?.message });
            const rej = await decide('engHead', id, 'REJECTED', 'Not this quarter');
            check('rejected at stage 1 (200)', rej.status === 200, { status: rej.status, msg: rej.body?.message });
            const r = await requestOf(id);
            check('status REJECTED', r?.status === 'REJECTED', r?.status);
            check('no HR membership was created', !(await coll('departmentmemberships').findOne({ companyMemberId: oid(P.mktHead.companyMemberId), departmentId: oid(D.hr) })));
            const late = await decide('hrHead', id, 'APPROVED', 'too late');
            check('a later approval is refused', late.status >= 400, late.status);
            check('still no HR membership', !(await coll('departmentmemberships').findOne({ companyMemberId: oid(P.mktHead.companyMemberId), departmentId: oid(D.hr) })));
            const view = await call('admin', 'GET', `/organization-approvals/requests/${id}`);
            check('the reason is visible to the requester', JSON.stringify(view.body).includes('Not this quarter'), view.status);
        },
    },
    {
        id: 7, title: 'Simulation matches effective access after publishing the same policy',
        async run() {
            const subject = P.mobileLead;
            const target = { targetType: 'TEAM', targetId: T.mobile, departmentContext: D.engineering };
            const rules = [{ permission: 'TASK_DELETE', state: 'ALLOW', scope: 'TEAM' }, { permission: 'PROJECT_UPDATE', state: 'DENY', scope: null }];
            const sim = await call('admin', 'POST', '/organization-simulator/simulate', { companyMemberId: subject.companyMemberId, mode: 'PROPOSED_POLICY', changes: [{ kind: 'POLICY', target: { targetType: 'TEAM', targetId: T.mobile }, rules }] });
            check('simulation runs and says it changes nothing', sim.status === 200 && sim.body?.data?.simulationOnly === true, { status: sim.status, msg: sim.body?.message, errors: sim.body?.errors });
            const predicted = new Map<string, boolean>((sim.body?.data?.rows ?? []).map((r: any) => [r.permission, r.simulated?.allowed]));
            check('nothing was published by the simulation', !(await coll('orgpermissionpolicies').findOne({ targetKey: `TEAM:${T.mobile}`, 'rules.permission': 'TASK_DELETE' })));
            const pub = await publishPolicy(target, rules);
            check('the same rules are published', pub.publish.status === 200 || pub.publish.status === 201, { status: pub.publish.status, msg: pub.publish.body?.message });
            const eff = await effective(subject.userId);
            const actual = new Map<string, boolean>((eff?.permissions ?? []).map((p: any) => [p.permission, p.final]));
            const diffs = [...predicted.keys()].filter((k) => actual.has(k) && predicted.get(k) !== actual.get(k));
            check(`every simulated permission equals effective access after publishing (${predicted.size} compared)`, predicted.size > 0 && diffs.length === 0, diffs.map((k) => ({ k, sim: predicted.get(k), eff: actual.get(k) })));
            check('the two changed permissions are as predicted', predicted.get('TASK_DELETE') === actual.get('TASK_DELETE') && predicted.get('PROJECT_UPDATE') === actual.get('PROJECT_UPDATE'), { TASK_DELETE: [predicted.get('TASK_DELETE'), actual.get('TASK_DELETE')], PROJECT_UPDATE: [predicted.get('PROJECT_UPDATE'), actual.get('PROJECT_UPDATE')] });
        },
    },
    {
        id: 8, title: 'Rollout: with the organization feature off (company B) every organization surface is closed and nothing applies',
        covers: 'OFF / SHADOW / ENFORCE per rule with the foundation off is also covered by tests/organization-mode-matrix.test.ts (run in the final suite).',
        async run() {
            const ov = await call('admin', 'GET', '/organization-analytics/overview');
            check('company A reports its rollout (enforce, delegation applied)', ov.body?.data?.rollout?.organizationPermissions === 'enforce' && ov.body?.data?.rollout?.delegationApplied === true, ov.body?.data?.rollout);
            for (const p of ['/departments', '/teams/org', '/organization-permissions/overview', '/organization-delegations', '/organization-approvals/requests', '/organization-transfers/history', '/organization-chart/hierarchy', '/organization-simulator/access']) {
                const r = await call('bAdmin', 'GET', p);
                const closed = r.status === 404 || r.status === 403 || (p.endsWith('/access') && (r.body?.data?.enabled === false || r.body?.data?.canSimulate === false));
                check(`company B: ${p} is closed`, closed, { status: r.status, data: JSON.stringify(r.body?.data ?? r.body?.message).slice(0, 120) });
            }
            const me = await call('bEmployee', 'GET', '/organization-permissions/me');
            check('company B employee: no organization policy is applied', me.status === 404 || me.body?.data?.enforced !== true, { status: me.status, enforced: me.body?.data?.enforced });
            const legacy = await call('bAdmin', 'GET', '/company/projects');
            check('company B keeps working without the feature (projects list 200)', legacy.status === 200, legacy.status);
            check('company B organization data untouched', (await coll('departments').countDocuments({ companyId: oid(B) })) === 1);
        },
    },
    {
        id: 9, title: 'Cross-company: an admin of company B has no authority over company A',
        async run() {
            const before = await coll('orgpermissionpolicies').countDocuments({ companyId: oid(A) });
            const attempts: Array<[string, string, string, unknown?]> = [
                ['read an A department', 'GET', `/departments/${D.engineering}`],
                ['rename an A department', 'PATCH', `/departments/${D.engineering}`, { name: 'Hacked' }],
                ['draft an A policy', 'PUT', '/organization-permissions/policy/draft', { target: { targetType: 'DEPARTMENT', targetId: D.engineering }, rules: [{ permission: 'TASK_ASSIGN', state: 'ALLOW' }], draftVersion: null }],
                ['read A effective access', 'GET', `/organization-permissions/effective/${P.feMember.userId}`],
                ['transfer an A employee', 'POST', '/organization-transfers/transfers/preview', { transfer: { kind: 'EMPLOYEE', companyMemberIds: [P.feMember.companyMemberId], source: { teamId: T.frontend }, destination: { teamId: T.backend, position: 'TEAM_MEMBER' }, departmentMembership: 'KEEP' } }],
                ['decide an A request', 'POST', `/organization-approvals/requests/${state2.multiRequest ?? new ObjectId().toHexString()}/decide`, { decision: 'APPROVED', version: 0 }],
                ['revoke an A delegation', 'POST', `/organization-delegations/${seed.delegations.scheduled}/revoke`, { version: 0, reason: 'x' }],
                ['change an A member status', 'PATCH', `/company/employees/${P.feMember.companyMemberId}/status`, { status: 'SUSPENDED' }],
            ];
            for (const [label, method, p, body] of attempts) {
                const r = await call('bAdmin', method, p, body);
                check(`company B admin cannot ${label}`, r.status === 403 || r.status === 404 || r.status === 400, { status: r.status, msg: r.body?.message });
            }
            check('company A department name unchanged', (await coll('departments').findOne({ _id: oid(D.engineering) }))?.name === 'Engineering');
            check('no A policy was written', (await coll('orgpermissionpolicies').countDocuments({ companyId: oid(A) })) === before);
            check('Farah is still active', (await coll('companymembers').findOne({ _id: oid(P.feMember.companyMemberId) }))?.status === 'ACTIVE');
            check('the scheduled A delegation is untouched', (await coll('orgdelegations').findOne({ _id: oid(seed.delegations.scheduled) }))?.status === 'SCHEDULED');
        },
    },
    {
        id: 10, title: 'Suspending a membership or an account refreshes access at once (no stale cache or session)',
        async run() {
            // Department membership: Farah's own view and her effective access change immediately.
            const cm = P.feMember.companyMemberId;
            const farah = { token: await login('feMember', true) };
            const meBefore = await call(farah, 'GET', '/organization-memberships/me');
            check('Farah sees Engineering in her organization', meBefore.status === 200 && JSON.stringify(meBefore.body).includes('Engineering'), meBefore.status);
            const eng = (await activeMemberships(cm)).find((m) => String(m.departmentId) === D.engineering);
            const s = await membershipChange('admin', { kind: 'SUSPEND', companyMemberId: cm, membershipId: String(eng?._id), resolution: { teams: 'KEEP', leadership: 'END' } });
            check('her Engineering membership is suspended', s.apply.status === 200 || s.apply.status === 201, { status: s.apply.status, msg: s.apply.body?.message, issues: s.preview.body?.data?.issues });
            const meAfter = await call(farah, 'GET', '/organization-memberships/me');
            const engNow = (meAfter.body?.data?.memberships ?? meAfter.body?.data?.departments ?? []).find((m: any) => (m.department?.name ?? m.name) === 'Engineering');
            check('her own view reflects it on the next request (same session)', !engNow || engNow.status === 'SUSPENDED', engNow ?? JSON.stringify(meAfter.body?.data).slice(0, 200));
            const eff = await effective(P.feMember.userId);
            check('effective access no longer uses the Engineering department path', !(eff?.paths ?? []).some((p: any) => p.kind === 'DEPARTMENT' && p.department?.name === 'Engineering' && p.departmentAccess !== false), (eff?.paths ?? []).map((p: any) => [p.kind, p.department?.name, p.departmentAccess]));
            const re = await membershipChange('admin', { kind: 'REACTIVATE', companyMemberId: cm, membershipId: String(eng?._id), asPrimary: true });
            check('reactivated', re.apply.status === 200 || re.apply.status === 201, { status: re.apply.status, msg: re.apply.body?.message });
            check('Engineering active again', !!(await activeMemberships(cm)).find((m) => String(m.departmentId) === D.engineering));
            // Company account: Dev Digital's live session stops working at once and comes back after reactivation.
            const dev = { token: await login('digitalHead', true) };
            check('Dev can use the API before', (await call(dev, 'GET', '/organization-memberships/me')).status === 200);
            const sus = await call('admin', 'PATCH', `/company/employees/${P.digitalHead.companyMemberId}/status`, { status: 'SUSPENDED' });
            check('the account is suspended by the admin', sus.status === 200, { status: sus.status, msg: sus.body?.message });
            const blocked = await call(dev, 'GET', '/organization-memberships/me');
            check('his existing session is refused immediately', blocked.status === 401 || blocked.status === 403, blocked.status);
            const relog = await login('digitalHead', true).then(() => 200, (e) => e.status);
            check('he cannot sign in again while suspended', relog !== 200, relog);
            const back = await call('admin', 'PATCH', `/company/employees/${P.digitalHead.companyMemberId}/status`, { status: 'ACTIVE' });
            check('reactivated by the admin', back.status === 200, back.status);
            const dev2 = { token: await login('digitalHead', true) };
            check('he can sign in and use the API again', (await call(dev2, 'GET', '/organization-memberships/me')).status === 200);
        },
    },
];
const state2: Record<string, any> = {};

async function main() {
    const only = process.argv.find((a) => a.startsWith('--only='))?.slice(7).split(',').map(Number);
    const client = await MongoClient.connect(state.mongoUri);
    db = client.db();
    const results: Workflow[] = [];
    try {
        for (const w of WORKFLOWS) {
            if (only && !only.includes(w.id)) continue;
            console.log(`\n▶ ${w.id}. ${w.title}`);
            steps = [];
            const start = Date.now();
            let error: string | undefined;
            try { await w.run(); } catch (e: any) { error = String(e?.stack ?? e).split('\n').slice(0, 3).join(' '); console.log(`   ERROR ${error}`); }
            const status = !error && steps.length > 0 && steps.every((s) => s.ok) ? 'PASS' : 'FAIL';
            results.push({ id: w.id, title: w.title, steps, status, error, ms: Date.now() - start, covers: w.covers });
            console.log(`${status} ${w.id}`);
        }
    } finally { await client.close(); }
    const file = path.join(OUT_DIR, 'e2e-results.json');
    let previous: Workflow[] = [];
    try { previous = JSON.parse(fs.readFileSync(file, 'utf8')).results ?? []; } catch { /* first run */ }
    const merged = new Map(previous.map((r) => [r.id, r]));
    for (const r of results) merged.set(r.id, r);
    const all = [...merged.values()].sort((a, b) => a.id - b.id);
    fs.writeFileSync(file, JSON.stringify({ generatedAt: new Date().toISOString(), passed: all.filter((r) => r.status === 'PASS').length, total: all.length, results: all }, null, 2));
    console.log(`\n${results.filter((r) => r.status === 'PASS').length}/${results.length} workflows passed this run`);
}
main().catch((e) => { console.error(e); process.exit(1); });
