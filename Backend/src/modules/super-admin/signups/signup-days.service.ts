import { Types } from 'mongoose';
import { SubscriptionEntitlementSyncService } from '../../../services/subscription-entitlement-sync.service';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { Company } from '../companies/company.model';
import { Plan } from '../plans/plans.model';
import { SubscriptionEvent } from '../subscriptions/subscription-event.model';
import { SubscriptionEventType } from '../subscriptions/subscription-event.types';
import { Subscription } from '../subscriptions/subscription.model';
import { SignupBillingService } from './signup-billing.service';
import { signupDays } from './signup-terms';

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

/** Gives companies that are still in their free days the number of days their plan has now. */
export class SignupDaysService {
    /** Companies whose end date would change. Not: paid, already locked, or extended by hand. */
    private static async affected(planId: string, days: number) {
        const plan: any = await Plan.findById(planId).select('price').lean();
        const total = plan ? signupDays({ price: plan.price, trialPeriodDays: days }) : 0;
        if (!total) return [];
        const now = Date.now();
        const subs = await Subscription.find({ planId, signupBilling: { $in: ['PAY_LATER', 'FREE'] }, currentPeriodEnd: { $gt: new Date(now) } })
            .select('companyId status signupBilling currentPeriodStart currentPeriodEnd')
            .lean();
        const extended = await SubscriptionEvent.distinct('subscriptionId', { subscriptionId: { $in: subs.map((s) => s._id) }, type: SubscriptionEventType.TRIAL_EXTENDED });
        const byHand = new Set(extended.map(String));
        return subs.flatMap((sub) => {
            if (byHand.has(String(sub._id))) return [];
            const old = +sub.currentPeriodEnd;
            const target = +sub.currentPeriodStart + total * DAY;
            // Fewer days never lock a company at once: it keeps one more day to pay.
            const end = target >= old ? target : Math.min(old, Math.max(target, now + DAY));
            return Math.abs(end - old) < MINUTE ? [] : [{ sub, end: new Date(end) }];
        });
    }

    static async count(planId: string, days: number): Promise<number> {
        return (await this.affected(planId, days)).length;
    }

    static async apply(planId: string, days: number, actorId: string): Promise<number> {
        let changed = 0;
        for (const { sub, end } of await this.affected(planId, days)) {
            try {
                // Only if nothing happened meanwhile: a payment must never be overwritten.
                const res = await Subscription.updateOne(
                    { _id: sub._id, planId, signupBilling: sub.signupBilling, currentPeriodEnd: sub.currentPeriodEnd },
                    { $set: { currentPeriodEnd: end } }
                );
                if (!res.modifiedCount) continue;
                await Company.updateOne({ _id: sub.companyId, signupAccessEndsAt: sub.currentPeriodEnd }, { $set: { signupAccessEndsAt: end } });
                changed++;
                const metadata = { days, from: sub.currentPeriodEnd, to: end };
                await SubscriptionEvent.create({
                    subscriptionId: sub._id, companyId: sub.companyId, type: SubscriptionEventType.TRIAL_DAYS_CHANGED,
                    toPlanId: new Types.ObjectId(planId), fromStatus: sub.status, toStatus: sub.status, effectiveAt: new Date(), performedBy: new Types.ObjectId(actorId), metadata,
                });
                await SubscriptionEntitlementSyncService.sync({
                    companyId: String(sub.companyId), toPlanId: planId, actorId, action: AuditAction.TRIAL_DAYS_CHANGED, effectiveDate: new Date(), metadata,
                });
                // Tells the admins the new date, in the app and by email.
                void SignupBillingService.notifyStart(String(sub.companyId)).catch((err) => console.error('[SignupDays] notice failed:', err?.message));
            } catch (err: any) {
                console.error(`[SignupDays] company ${sub.companyId}:`, err?.message);
            }
        }
        return changed;
    }
}
