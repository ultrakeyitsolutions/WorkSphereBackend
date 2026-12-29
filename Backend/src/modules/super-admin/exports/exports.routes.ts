import { Router } from 'express';
import { catchAsync } from '../../../utils/catchAsync';
import { sendCsv, writeCsv } from '../../../utils/csv';
import { buildSearchRegex } from '../../../utils/regex';
import { AuditLogService } from '../../audit-logs/audit-log.service';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { AuthSession } from '../../auth/session/auth-session.model';
import { Role } from '../../roles/role.model';
import { User } from '../../users/user.model';
import { RevenueAnalyticsService } from '../analytics/revenue.service';
import { Company } from '../companies/company.model';
import { Plan } from '../plans/plans.model';
import { actorOf } from '../shared/parse-body';
import { requireSuperAdmin } from '../shared/super-admin-guard';
import { Subscription } from '../subscriptions/subscription.model';

/** Mounted at /superadmin/exports. Users: owners only; subscriptions and revenue: finance too (team/platform-access.ts). */
const router = Router();
router.use(requireSuperAdmin);

const text = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, 100) : '');
const note = (req: any, what: string, rows: number | null) => {
    if (rows === null) return;
    AuditLogService.log({ action: AuditAction.PLATFORM_DATA_EXPORTED, actorId: actorOf(req), success: true, description: `${what} exported (${rows} rows)`, metadata: { what, rows, filters: req.query }, req }).catch(() => {});
};

router.get('/users', catchAsync(async (req, res) => {
    // The same filters as the list on the screen.
    const filter: any = { status: { $ne: 'DEACTIVATED' } };
    const status = text(req.query.status).toUpperCase();
    if (status === 'ALL') delete filter.status;
    else if (status) filter.status = status;
    if (/^[a-f0-9]{24}$/i.test(text(req.query.companyId))) filter.companyId = text(req.query.companyId);
    if (text(req.query.search)) {
        const regex = buildSearchRegex(text(req.query.search));
        filter.$or = [{ name: regex }, { email: regex }];
    }
    const roles = new Map((await Role.find({}).select('name').lean()).map((r: any) => [String(r._id), r.name as string]));
    const role = text(req.query.role).toLowerCase();
    if (role) filter.role = { $in: [...roles].filter(([, name]) => name.toLowerCase() === role).map(([id]) => id) };
    const companies = new Map((await Company.find({}).select('name').lean()).map((c: any) => [String(c._id), c.name as string]));
    const lastSeen = new Map((await AuthSession.aggregate([{ $group: { _id: '$userId', at: { $max: '$lastUsedAt' } } }])).map((s: any) => [String(s._id), s.at as Date]));

    const rows = await sendCsv(res, 'users', (out) => writeCsv<any>(out, [
        ['Name', (u) => u.name], ['Email', (u) => u.email], ['Phone', (u) => u.phoneNumber],
        ['Company', (u) => companies.get(String(u.companyId))], ['Role', (u) => roles.get(String(u.role))],
        ['Status', (u) => u.status], ['Two-factor', (u) => (u.mfaEnabled ? 'Yes' : 'No')],
        ['Last active (7 days)', (u) => lastSeen.get(String(u._id))], ['Joined', (u) => u.createdAt],
    ], User.find(filter).select('name email phoneNumber companyId role status mfaEnabled createdAt').sort({ createdAt: -1 }).lean().cursor({ batchSize: 1000 }) as any));
    note(req, 'Users', rows);
}));

router.get('/subscriptions', catchAsync(async (req, res) => {
    const filter: any = {};
    if (text(req.query.status)) filter.status = text(req.query.status).toUpperCase();
    const companies = new Map((await Company.find({}).select('name companyEmail status country').lean()).map((c: any) => [String(c._id), c]));
    const plans = new Map((await Plan.find({}).select('name code price billingCycle currency').lean()).map((p: any) => [String(p._id), p]));
    const company = (s: any) => companies.get(String(s.companyId));
    const plan = (s: any) => plans.get(String(s.planId));
    const rows = await sendCsv(res, 'subscriptions', (out) => writeCsv<any>(out, [
        ['Company', (s) => company(s)?.name], ['Company email', (s) => company(s)?.companyEmail], ['Company status', (s) => company(s)?.status],
        ['Plan', (s) => plan(s)?.name], ['Billing cycle', (s) => plan(s)?.billingCycle],
        ['Price', (s) => (s.isComplimentary ? 0 : s.pricingOverride ?? plan(s)?.price)], ['Currency', (s) => plan(s)?.currency],
        ['Status', (s) => s.status], ['Complimentary', (s) => (s.isComplimentary ? 'Yes' : 'No')], ['AutoPay', (s) => (s.autoPay?.enabled ? 'Yes' : 'No')],
        ['Period start', (s) => s.currentPeriodStart], ['Period end', (s) => s.currentPeriodEnd], ['Ends at period end', (s) => (s.cancelAtPeriodEnd ? 'Yes' : 'No')],
        ['Created', (s) => s.createdAt],
    ], Subscription.find(filter).sort({ createdAt: -1 }).lean().cursor({ batchSize: 1000 }) as any));
    note(req, 'Subscriptions', rows);
}));

router.get('/revenue', catchAsync(async (req, res) => {
    const { series, currency } = await RevenueAnalyticsService.getRevenue(Number(req.query.months) || 12);
    const rows = await sendCsv(res, 'revenue', (out) => writeCsv<any>(out, [
        ['Month', (m) => m.month], [`Collected after refunds (${currency})`, (m) => m.revenue], ['Payments', (m) => m.payments],
        ['Failed payments', (m) => m.failedPayments], ['New subscriptions', (m) => m.newSubscriptions], ['Ended subscriptions', (m) => m.cancellations],
    ], series));
    note(req, 'Revenue', rows);
}));

export default router;
