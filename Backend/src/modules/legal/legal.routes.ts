import { Router } from 'express';
import { authenticate } from '../../middleware/auth.middleware';
import { blockImpersonatedOperations } from '../../middleware/impersonation.middleware';
import { catchAsync } from '../../utils/catchAsync';
import { sendCsv, writeCsv } from '../../utils/csv';
import { sendSuccess } from '../../utils/response';
import { AuditLogService } from '../audit-logs/audit-log.service';
import { AuditAction } from '../audit-logs/audit-log.types';
import { actorOf, objectId, parseBody } from '../super-admin/shared/parse-body';
import { requireSuperAdmin } from '../super-admin/shared/super-admin-guard';
import { legalAcceptSchema, legalDraftSchema, legalKind, LegalService } from './legal.service';

/** Mounted at /public/legal. No sign-in. */
export const publicLegalRoutes = Router();
publicLegalRoutes.get('/', catchAsync(async (_req, res) => {
    sendSuccess(res, 'Published documents', await LegalService.current());
}));
publicLegalRoutes.get('/:kind', catchAsync(async (req, res) => {
    sendSuccess(res, 'Document', await LegalService.text(legalKind(req.params.kind)));
}));

/** Mounted at /legal. Anyone who is signed in, for themselves. */
export const legalRoutes = Router();
legalRoutes.use(authenticate);
legalRoutes.get('/pending', catchAsync(async (req: any, res) => {
    // The platform team wrote it; someone who is signed in as another person can't accept for them.
    const ask = req.user.role !== 'SUPER_ADMIN' && !req.isImpersonating && !req.user.isImpersonating;
    sendSuccess(res, 'Documents to accept', ask ? await LegalService.pending(req.user.userId) : []);
}));
legalRoutes.post('/accept', blockImpersonatedOperations(), catchAsync(async (req: any, res) => {
    await LegalService.accept(req.user.userId, parseBody(legalAcceptSchema, req.body).documentIds, req.user.companyId ? String(req.user.companyId) : null, req);
    sendSuccess(res, 'Accepted', null);
}));

/** Mounted at /superadmin/legal. */
export const platformLegalRoutes = Router();
platformLegalRoutes.use(requireSuperAdmin);
platformLegalRoutes.get('/', catchAsync(async (_req, res) => {
    sendSuccess(res, 'Terms and privacy', await LegalService.overview());
}));
platformLegalRoutes.put('/:kind/draft', catchAsync(async (req, res) => {
    sendSuccess(res, 'Draft saved', await LegalService.saveDraft(legalKind(req.params.kind), parseBody(legalDraftSchema, req.body) as any, actorOf(req)));
}));
platformLegalRoutes.delete('/:kind/draft', catchAsync(async (req, res) => {
    sendSuccess(res, 'Draft deleted', await LegalService.deleteDraft(legalKind(req.params.kind)));
}));
platformLegalRoutes.post('/:kind/publish', catchAsync(async (req, res) => {
    sendSuccess(res, 'Published', await LegalService.publish(legalKind(req.params.kind), actorOf(req)));
}));
/** Who accepted this version, and when. */
platformLegalRoutes.get('/versions/:id/acceptances/export', catchAsync(async (req, res) => {
    const id = objectId(req.params.id, 'Document');
    const rows = await sendCsv(res, 'acceptances', (out) => writeCsv<any>(out, [
        ['Accepted at (UTC)', (a) => a.acceptedAt], ['Email', (a) => a.email], ['Company', (a) => a.companyName],
        ['Document', (a) => a.kind], ['Version', (a) => a.version], ['IP address', (a) => a.ip], ['Device', (a) => a.userAgent],
    ], LegalService.acceptances(id) as any));
    if (rows !== null) AuditLogService.log({ action: AuditAction.PLATFORM_DATA_EXPORTED, actorId: actorOf(req), success: true, description: `Acceptances exported (${rows} rows)`, metadata: { documentId: id }, req }).catch(() => {});
}));
