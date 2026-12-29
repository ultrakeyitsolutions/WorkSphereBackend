import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../../utils/AppError';
import { AuditLogService } from '../../audit-logs/audit-log.service';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { PaymentAttempt } from '../../payments/models/payment-attempt.model';
import { PaymentAttemptState } from '../../payments/models/payment-attempt.types';
import { Plan } from '../plans/plans.model';
import { objectId } from '../shared/parse-body';
import { Coupon, ICoupon } from './coupon.model';

const PAID = [PaymentAttemptState.SUCCEEDED, PaymentAttemptState.REFUNDED];
const OPEN = [PaymentAttemptState.INITIATED, PaymentAttemptState.PROCESSING, PaymentAttemptState.PENDING, PaymentAttemptState.UNKNOWN, PaymentAttemptState.RECONCILING];
/** An open checkout keeps its place for this long, so a coupon is not given out more often than allowed. */
const HOLD_MS = 30 * 60 * 1000;

const date = z.string().datetime({ offset: true }).nullable();
const terms = {
    maxUses: z.number().int().min(1).max(1_000_000).nullable(),
    maxUsesPerCompany: z.number().int().min(1).max(100),
    startsAt: date,
    expiresAt: date,
    planIds: z.array(z.string().regex(/^[a-f\d]{24}$/i, 'Unknown plan')).max(50),
    note: z.string().trim().max(300),
};
export const createCouponSchema = z
    .object({
        code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{3,30}$/, 'Use 3 to 30 letters, numbers, "-" or "_" for the code'),
        percentOff: z.number().min(1, 'Enter 1 to 100 percent').max(100, 'Enter 1 to 100 percent').nullable().default(null),
        amountOff: z.number().min(1, 'Enter an amount of at least 1').max(10_000_000).nullable().default(null),
        maxUses: terms.maxUses.default(null),
        maxUsesPerCompany: terms.maxUsesPerCompany.default(1),
        startsAt: terms.startsAt.default(null),
        expiresAt: terms.expiresAt.default(null),
        planIds: terms.planIds.default([]),
        note: terms.note.default(''),
    })
    .strict()
    .refine((v) => (v.percentOff === null) !== (v.amountOff === null), 'Enter either a percentage or an amount');
/** What it is worth can't change afterwards: people may have been told about it. */
export const updateCouponSchema = z.object({ ...terms, isActive: z.boolean() }).partial().strict();

export interface AppliedCoupon {
    couponId: Types.ObjectId;
    code: string;
    percentOff: number | null;
    amountOff: number | null;
    /** What it took off this payment, in minor units. */
    discount: number;
}

const checkDates = (startsAt?: Date | string | null, expiresAt?: Date | string | null) => {
    if (expiresAt && startsAt && +new Date(expiresAt) <= +new Date(startsAt)) throw AppError.badRequest('The coupon must end after it starts.');
};

export class CouponService {
    static async list() {
        const [coupons, uses] = await Promise.all([
            Coupon.find({}).sort({ createdAt: -1 }).populate('planIds', 'name').lean(),
            PaymentAttempt.aggregate([
                { $match: { 'coupon.couponId': { $ne: null }, state: { $in: PAID } } },
                { $group: { _id: '$coupon.couponId', uses: { $sum: 1 }, discount: { $sum: '$coupon.discount' } } },
            ]),
        ]);
        const used = new Map(uses.map((u: any) => [String(u._id), u]));
        const now = Date.now();
        return coupons.map((c: any) => {
            const u = used.get(String(c._id));
            const times = u?.uses ?? 0;
            const status = !c.isActive ? 'OFF' : c.expiresAt && +new Date(c.expiresAt) <= now ? 'EXPIRED' : c.maxUses && times >= c.maxUses ? 'USED_UP' : c.startsAt && +new Date(c.startsAt) > now ? 'SCHEDULED' : 'ACTIVE';
            return {
                id: String(c._id), code: c.code, percentOff: c.percentOff, amountOff: c.amountOff, maxUses: c.maxUses, maxUsesPerCompany: c.maxUsesPerCompany,
                startsAt: c.startsAt, expiresAt: c.expiresAt, plans: (c.planIds || []).map((p: any) => ({ id: String(p._id), name: p.name })),
                isActive: c.isActive, note: c.note, status, uses: times, totalDiscount: (u?.discount ?? 0) / 100, createdAt: c.createdAt,
            };
        });
    }

    static async create(input: z.infer<typeof createCouponSchema>, actorId: string) {
        checkDates(input.startsAt, input.expiresAt);
        if (input.expiresAt && new Date(input.expiresAt) <= new Date()) throw AppError.badRequest('The end date must be in the future.');
        await this.checkPlans(input.planIds);
        try {
            await Coupon.create({ ...input, createdBy: new Types.ObjectId(actorId) } as any);
        } catch (err: any) {
            if (err?.code === 11000) throw AppError.conflict(`The code ${input.code} already exists.`);
            throw err;
        }
        this.audit(actorId, `Coupon ${input.code} created`, { ...input });
        return this.list();
    }

    static async update(id: string, input: z.infer<typeof updateCouponSchema>, actorId: string) {
        const coupon = await Coupon.findById(objectId(id, 'Coupon'));
        if (!coupon) throw AppError.notFound('Coupon not found');
        if (input.planIds) await this.checkPlans(input.planIds);
        coupon.set(input);
        checkDates(coupon.startsAt, coupon.expiresAt);
        await coupon.save();
        this.audit(actorId, `Coupon ${coupon.code} changed`, { ...input });
        return this.list();
    }

    /** Only while nobody used it: afterwards payments refer to it, and it can be switched off instead. */
    static async remove(id: string, actorId: string) {
        const coupon = await Coupon.findById(objectId(id, 'Coupon'));
        if (!coupon) throw AppError.notFound('Coupon not found');
        if (await PaymentAttempt.exists({ 'coupon.couponId': coupon._id, state: { $in: [...PAID, ...OPEN] } })) {
            throw AppError.conflict('This coupon was already used. Switch it off instead.');
        }
        await coupon.deleteOne();
        this.audit(actorId, `Coupon ${coupon.code} deleted`, {});
        return this.list();
    }

    /** What the code takes off `price` (minor units) for this company and plan, or a clear refusal. */
    static async apply(rawCode: string, companyId: string, planId: string, price: number): Promise<AppliedCoupon> {
        const code = String(rawCode).trim().toUpperCase().slice(0, 40);
        const coupon = await Coupon.findOne({ code }).lean();
        const now = Date.now();
        if (!coupon || !coupon.isActive || (coupon.startsAt && +coupon.startsAt > now)) throw AppError.badRequest('This coupon code is not valid.', { code: 'COUPON_INVALID' });
        if (coupon.expiresAt && +coupon.expiresAt <= now) throw AppError.badRequest('This coupon has expired.', { code: 'COUPON_INVALID' });
        if (coupon.planIds.length && !coupon.planIds.some((p) => String(p) === String(planId))) throw AppError.badRequest('This coupon does not apply to this plan.', { code: 'COUPON_INVALID' });
        if (price <= 0) throw AppError.badRequest('There is nothing to pay, so no coupon is needed.', { code: 'COUPON_INVALID' });
        await this.assertAvailable(coupon as any, companyId);
        const off = coupon.percentOff !== null ? (price * coupon.percentOff) / 100 : (coupon.amountOff ?? 0) * 100;
        return {
            couponId: coupon._id as Types.ObjectId, code: coupon.code, percentOff: coupon.percentOff, amountOff: coupon.amountOff,
            discount: Math.min(price, Math.round(off)),
        };
    }

    /**
     * Called again after a checkout was saved: two companies taking the last use at the same moment
     * both see each other then, so the limit holds.
     */
    static async stillAvailable(couponId: Types.ObjectId, companyId: string): Promise<boolean> {
        const coupon = await Coupon.findById(couponId).lean();
        if (!coupon) return false;
        return this.assertAvailable(coupon as any, companyId).then(() => true, () => false);
    }

    private static async assertAvailable(coupon: ICoupon & { _id: Types.ObjectId }, companyId: string): Promise<void> {
        const mine = await PaymentAttempt.countDocuments({ 'coupon.couponId': coupon._id, companyId: new Types.ObjectId(companyId), state: { $in: PAID } });
        if (mine >= coupon.maxUsesPerCompany) throw AppError.badRequest('Your company has already used this coupon.', { code: 'COUPON_INVALID' });
        if (!coupon.maxUses) return;
        const used = await PaymentAttempt.countDocuments({
            'coupon.couponId': coupon._id,
            $or: [
                { state: { $in: PAID } },
                { state: { $in: OPEN }, companyId: { $ne: new Types.ObjectId(companyId) }, createdAt: { $gt: new Date(Date.now() - HOLD_MS) } },
            ],
        });
        if (used >= coupon.maxUses) throw AppError.badRequest('This coupon has been used up.', { code: 'COUPON_INVALID' });
    }

    private static async checkPlans(ids: string[]) {
        const unique = [...new Set(ids)];
        if (unique.length && (await Plan.countDocuments({ _id: { $in: unique } })) !== unique.length) throw AppError.badRequest('One of the plans no longer exists.');
    }

    private static audit(actorId: string, description: string, metadata: Record<string, unknown>) {
        AuditLogService.log({ action: AuditAction.COUPON_CHANGED, actorId, success: true, description, metadata }).catch(() => {});
    }
}
