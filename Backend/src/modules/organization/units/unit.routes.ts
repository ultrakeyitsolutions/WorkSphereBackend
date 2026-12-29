/**
 * My Department and My Team: /api/v1/organization-units. `:kind` is departments or teams.
 *
 *   GET   /access                       the units the caller leads and what is switched on for them
 *   GET   /:kind/:id                    leaders, teams and totals
 *   GET   /:kind/:id/members            ?search&teamId&position&status&withoutTeam&page&limit
 *   GET   /:kind/:id/members/:userId    one person, with work and attendance where allowed
 *   GET   /:kind/:id/work               ?period&startDate&endDate          switch UNIT_WORK_VIEW
 *   GET   /:kind/:id/tasks              ?state&teamId&userId&projectId     switch UNIT_WORK_VIEW
 *   GET   /:kind/:id/activity           ?period                            switch UNIT_WORK_VIEW
 *   GET   /:kind/:id/attendance         ?period&availability&late&search   switch UNIT_ATTENDANCE_VIEW
 *   GET   /:kind/:id/approvals          what the caller may decide
 *   PATCH /:kind/:id/approvals/:type/:requestId   { decision, reason }     switch UNIT_*_REVIEW
 *
 * The caller's units, modules and switches are read on every request (unit-access.ts); an id outside
 * the caller's units is a 404.
 */
import { Router, Response } from 'express';
import { z, type ZodType } from 'zod';
import { authenticate } from '../../../middleware/auth.middleware';
import { AppError } from '../../../utils/AppError';
import { catchAsync } from '../../../utils/catchAsync';
import { sendSuccess } from '../../../utils/response';
import type { AuthenticatedRequest } from '../../auth/auth.types';
import { withRequestReuse } from '../../access-control/access-context';
import { fail } from '../department-management.service';
import { UnitAccess } from './unit-access';
import { UnitApprovalsService } from './unit-approvals.service';
import { AVAILABILITY, TASK_STATES, UnitInsightsService } from './unit-insights.service';
import { UNIT_ATTENDANCE_VIEW, UNIT_CORRECTION_REVIEW, UNIT_LEAVE_REVIEW, UNIT_WORK_VIEW } from './unit.permissions';
import { OrganizationUnitService, type UnitKind } from './unit.service';

const router = Router();
router.use(authenticate);

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id').transform((id) => id.toLowerCase());
const flag = z.enum(['true', 'false']).transform((v) => v === 'true').optional();
const search = z.string().trim().max(100).optional();
const paging = { page: z.coerce.number().int().min(1).max(100_000).default(1), limit: z.coerce.number().int().min(1).max(100).default(25) };
const period = { period: z.string().max(20).optional(), startDate: z.string().max(10).optional(), endDate: z.string().max(10).optional() };
const params = z.object({ kind: z.enum(['departments', 'teams']), id: objectId });
const SCHEMA = {
    members: z.object({ search, teamId: objectId.optional(), position: z.enum(['HEAD', 'ASSISTANT_HEAD', 'TEAM_LEAD', 'TEAM_OPERATOR', 'MEMBER']).optional(), status: z.enum(['ACTIVE', 'SUSPENDED']).optional(), withoutTeam: flag, ...paging }),
    period: z.object(period),
    tasks: z.object({ state: z.enum(TASK_STATES).default('open'), teamId: objectId.optional(), userId: objectId.optional(), projectId: objectId.optional(), search, ...paging }),
    attendance: z.object({ ...period, availability: z.enum(AVAILABILITY).optional(), late: flag, search, ...paging }),
    decision: z.object({ decision: z.enum(['approve', 'reject']), reason: z.string().trim().max(500).optional() }).strict(),
};
const parse = <S extends ZodType>(schema: S, value: unknown): z.output<S> => {
    const result = schema.safeParse(value ?? {});
    if (!result.success) throw AppError.badRequest('Invalid request', result.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })));
    return result.data;
};

interface Call { req: AuthenticatedRequest; access: UnitAccess; kind: UnitKind; id: string }
/** Leads the unit first (404), then the switch (403), then the data. */
const unit = (message: string, answer: (call: Call) => Promise<unknown>) =>
    catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(async () => {
        const { kind, id } = parse(params, req.params);
        const access = (await UnitAccess.of(req)).requireLeader();
        await OrganizationUnitService.unit(access.viewer, kind, id);
        res.setHeader('Cache-Control', 'no-store');
        return sendSuccess(res, message, await answer({ req, access, kind, id }));
    }));
const peopleOf = ({ access, kind, id }: Call) => OrganizationUnitService.unit(access.viewer, kind, id);

router.get('/access', catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(async () => {
    const access = await UnitAccess.of(req);
    const units = await OrganizationUnitService.access(access.viewer.userId, access.viewer.companyId);
    const leads = units.departments.length > 0 || units.teams.length > 0;
    return sendSuccess(res, 'Units you lead', { ...units, can: leads ? await access.rights() : null });
})));

router.get('/:kind/:id', unit('Unit', ({ access, kind, id }) =>
    (kind === 'departments' ? OrganizationUnitService.department(access.viewer, id) : OrganizationUnitService.team(access.viewer, id))));

router.get('/:kind/:id/members', unit('Members', async ({ req, access, kind, id }) => {
    const q = parse(SCHEMA.members, req.query);
    const result = kind === 'departments' ? await OrganizationUnitService.departmentMembers(access.viewer, id, q) : await OrganizationUnitService.teamMembers(access.viewer, id, q);
    if (!await access.may(UNIT_ATTENDANCE_VIEW)) return result;
    const today = await UnitInsightsService.availability(access.viewer.companyId, result.items.map((p) => p.userId));
    return { ...result, items: result.items.map((p) => ({ ...p, availability: today.get(p.userId)?.availability ?? null })) };
}));

router.get('/:kind/:id/members/:userId', unit('Member', async (call) => {
    const { req, access, kind, id } = call;
    const userId = parse(objectId, req.params.userId);
    const person = (await peopleOf(call)).people.find((p) => p.userId === userId);
    if (!person) throw fail(404, 'Member not found', 'MEMBER_NOT_FOUND');
    const { work, projects, attendance } = await access.rights();
    // A suspended person is not part of any calculation.
    const scope = person.status === 'ACTIVE' && (work || attendance) ? await access.scope(kind, id) : null;
    const [tasks, days] = await Promise.all([
        scope && work ? UnitInsightsService.personWork(scope, userId, projects) : null,
        scope && attendance ? UnitInsightsService.personAttendance(scope, userId) : null,
    ]);
    return { person, work: tasks, attendance: days };
}));

router.get('/:kind/:id/work', unit('Work', async (call) => {
    await call.access.require(UNIT_WORK_VIEW);
    const [scope, people, { projects }] = await Promise.all([call.access.scope(call.kind, call.id), peopleOf(call), call.access.rights()]);
    return UnitInsightsService.work(scope, people, parse(SCHEMA.period, call.req.query), projects);
}));

router.get('/:kind/:id/tasks', unit('Tasks', async (call) => {
    await call.access.require(UNIT_WORK_VIEW);
    return UnitInsightsService.tasks(await call.access.scope(call.kind, call.id), await peopleOf(call), parse(SCHEMA.tasks, call.req.query));
}));

router.get('/:kind/:id/activity', unit('Activity', async (call) => {
    await call.access.require(UNIT_WORK_VIEW);
    return UnitInsightsService.activity(await call.access.scope(call.kind, call.id), parse(SCHEMA.period, call.req.query));
}));

router.get('/:kind/:id/attendance', unit('Attendance', async (call) => {
    await call.access.require(UNIT_ATTENDANCE_VIEW);
    return UnitInsightsService.attendance(await call.access.scope(call.kind, call.id), parse(SCHEMA.attendance, call.req.query));
}));

router.get('/:kind/:id/approvals', unit('Approvals', async (call) => {
    const { leaveReview, correctionReview } = await call.access.rights();
    const { people } = await peopleOf(call);
    const [leave, corrections] = await Promise.all([
        leaveReview ? UnitApprovalsService.list(call.access.viewer, call.id, people, 'leave') : null,
        correctionReview ? UnitApprovalsService.list(call.access.viewer, call.id, people, 'corrections') : null,
    ]);
    return { leave, corrections };
}));

router.patch('/:kind/:id/approvals/:type/:requestId', unit('Decision saved', async (call) => {
    const type = parse(z.enum(['leave', 'corrections']), call.req.params.type);
    const { decision, reason } = parse(SCHEMA.decision, call.req.body);
    await call.access.require(type === 'leave' ? UNIT_LEAVE_REVIEW : UNIT_CORRECTION_REVIEW);
    await UnitApprovalsService.decide(call.access.viewer, call.id, (await peopleOf(call)).people, type, parse(objectId, call.req.params.requestId), decision === 'approve', reason);
    return { decision };
}));

export default router;
