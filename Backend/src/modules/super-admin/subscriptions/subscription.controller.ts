import { Request, Response } from 'express';
import { catchAsync } from '../../../utils/catchAsync';
import { SubscriptionService } from './subscription.service';
import { TrialService } from './trial.service';
import { PlanChangeRequestService } from './plan-change-request.service';
import { sendSuccess } from '../../../utils/response';
import {
    CreateSubscriptionInput,
    ChangePlanInput,
    PauseSubscriptionInput,
    ResumeSubscriptionInput,
    CancelSubscriptionInput,
    ComplimentarySubscriptionInput,
} from './subscription.schema';

export class SubscriptionController {
    static getSubscription = catchAsync(async (req: Request, res: Response) => {
        const { companyId } = req.params as { companyId: string };
        const result = await SubscriptionService.getCompanySubscription(companyId);

        if (!result) {
            // No live subscription: still return the last one + history (e.g. when it was stopped).
            const history = await SubscriptionService.getLastSubscriptionWithHistory(companyId);
            const planRequests = await PlanChangeRequestService.listForCompany(companyId).catch(() => []);
            return sendSuccess(res, 'No active subscription for this company', {
                hasSubscription: false,
                subscription: null,
                lastSubscription: history.lastSubscription,
                events: history.events,
                planRequests,
            });
        }

        const planRequests = await PlanChangeRequestService.listForCompany(companyId).catch(() => []);
        sendSuccess(res, 'Subscription retrieved successfully', {
            hasSubscription: true,
            ...result,
            planRequests,
        });
    });

    static listPlanRequests = catchAsync(async (req: Request, res: Response) => {
        const { companyId } = req.params as { companyId: string };
        const items = await PlanChangeRequestService.listForCompany(companyId);
        sendSuccess(res, 'Plan requests retrieved', items);
    });

    /** Body: { immediate?: boolean (default true), note?: string } */
    static approvePlanRequest = catchAsync(async (req: Request, res: Response) => {
        const { companyId, requestId } = req.params as { companyId: string; requestId: string };
        const adminId = (req as any).user.userId;
        const { immediate, note } = (req.body || {}) as { immediate?: boolean; note?: string };
        const request = await PlanChangeRequestService.approve(companyId, requestId, adminId, { immediate, note });
        sendSuccess(res, immediate === false ? 'Approved: the plan changes when the current period ends' : 'Approved: plan changed', request);
    });

    /** Body: { note: string } — shown to the company. */
    static rejectPlanRequest = catchAsync(async (req: Request, res: Response) => {
        const { companyId, requestId } = req.params as { companyId: string; requestId: string };
        const adminId = (req as any).user.userId;
        const request = await PlanChangeRequestService.reject(companyId, requestId, adminId, (req.body || {}).note);
        sendSuccess(res, 'Request declined', request);
    });

    static createSubscription = catchAsync(async (req: Request<any, any, CreateSubscriptionInput>, res: Response) => {
        // Here req.params is not typed from the generic Request in express unless we extend it or specify it,
        // let's just cast params to generic Record.
        const { companyId } = req.params as any;
        const adminId = (req as any).user.userId;

        const { planId, periodStart } = req.body;
        const opts = periodStart ? { periodStart: new Date(periodStart) } : undefined;

        const sub = await SubscriptionService.createSubscription(companyId, planId, adminId, opts);
        sendSuccess(res, 'Subscription created successfully', sub, 201);
    });

    static upgradePlan = catchAsync(async (req: Request<any, any, ChangePlanInput>, res: Response) => {
        const { companyId } = req.params as any;
        const adminId = (req as any).user.userId;
        const { planId, effectiveImmediate } = req.body;
        const isImmediate = effectiveImmediate !== false;

        const sub = await SubscriptionService.changePlan(companyId, planId, adminId, isImmediate);
        sendSuccess(res, 'Plan upgraded successfully', sub, 200);
    });

    static downgradePlan = catchAsync(async (req: Request<any, any, ChangePlanInput>, res: Response) => {
        const { companyId } = req.params as any;
        const adminId = (req as any).user.userId;
        const { planId, effectiveImmediate } = req.body;
        const isImmediate = effectiveImmediate !== false;

        const sub = await SubscriptionService.changePlan(companyId, planId, adminId, isImmediate);
        sendSuccess(res, 'Plan downgraded successfully', sub, 200);
    });

    static pauseSubscription = catchAsync(async (req: Request<any, any, PauseSubscriptionInput>, res: Response) => {
        const { companyId } = req.params as any;
        const adminId = (req as any).user.userId;
        const { pauseFrom, resumeAt, reason } = req.body;

        const pFrom = pauseFrom ? new Date(pauseFrom) : undefined;
        const rAt = resumeAt ? new Date(resumeAt) : undefined;

        const sub = await SubscriptionService.pauseSubscription(companyId, adminId, pFrom, rAt, reason);
        sendSuccess(res, 'Subscription paused successfully', sub, 200);
    });

    static resumeSubscription = catchAsync(async (req: Request<any, any, ResumeSubscriptionInput>, res: Response) => {
        const { companyId } = req.params as any;
        const adminId = (req as any).user.userId;
        const { resumeImmediate } = req.body;

        const sub = await SubscriptionService.resumeSubscription(companyId, adminId, resumeImmediate);
        sendSuccess(res, 'Subscription resumed successfully', sub, 200);
    });

    static cancelSubscription = catchAsync(async (req: Request<any, any, CancelSubscriptionInput>, res: Response) => {
        const { companyId } = req.params as any;
        const adminId = (req as any).user.userId;
        const { cancelImmediate, reason, effectiveAt } = req.body;

        const sub = await SubscriptionService.cancelSubscription(companyId, adminId, cancelImmediate, reason, effectiveAt);
        const message = effectiveAt
            ? 'Subscription stop scheduled successfully'
            : cancelImmediate
              ? 'Subscription stopped successfully'
              : 'Subscription will be cancelled at the end of the billing period';
        sendSuccess(res, message, sub, 200);
    });

    static renewSubscription = catchAsync(async (req: Request, res: Response) => {
        const { companyId } = req.params as any;
        const adminId = (req as any).user.userId;
        const result = await SubscriptionService.renewSubscription(companyId, adminId);
        const message =
            result.outcome === 'STOP_REMOVED'
                ? 'Scheduled stop removed — the plan continues as normal'
                : `Subscription reactivated until ${new Date(result.activeUntil as any).toDateString()}`;
        sendSuccess(res, message, result, 200);
    });

    static removeScheduledStop = catchAsync(async (req: Request, res: Response) => {
        const { companyId } = req.params as any;
        const adminId = (req as any).user.userId;
        const sub = await SubscriptionService.removeScheduledStop(companyId, adminId);
        sendSuccess(res, 'Scheduled stop removed', sub, 200);
    });

    static startTrial = catchAsync(async (req: Request<any, any, any>, res: Response) => {
        const { planId, days } = req.body;
        sendSuccess(res, 'Trial started', await TrialService.start(req.params.companyId, planId, days, (req as any).user.userId));
    });

    static extendTrial = catchAsync(async (req: Request<any, any, any>, res: Response) => {
        sendSuccess(res, 'Trial extended', await TrialService.extend(req.params.companyId, req.body.days, (req as any).user.userId));
    });

    static endTrial = catchAsync(async (req: Request<any, any, any>, res: Response) => {
        sendSuccess(res, 'Trial ended', await TrialService.end(req.params.companyId, (req as any).user.userId, req.body.reason));
    });

    static convertTrial = catchAsync(async (req: Request<any, any, any>, res: Response) => {
        sendSuccess(res, 'Trial converted to a paid plan', await TrialService.convert(req.params.companyId, (req as any).user.userId, req.body));
    });

    static grantComplimentaryPlan = catchAsync(async (req: Request<any, any, ComplimentarySubscriptionInput>, res: Response) => {
        const { companyId } = req.params as any;
        const adminId = (req as any).user.userId;
        const { planId, reason, durationDays, periodEnd } = req.body;

        const sub = await SubscriptionService.grantComplimentaryPlan(companyId, planId, adminId, {
            reason,
            durationDays,
            periodEnd: periodEnd ? new Date(periodEnd) : undefined,
        });
        sendSuccess(res, 'Complimentary plan granted successfully', sub, 200);
    });
}
