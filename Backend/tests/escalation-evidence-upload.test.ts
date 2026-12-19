import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Types } from 'mongoose';
import { EscalationController } from '../src/modules/escalation/controllers/escalation.controller';
import { EscalationCase } from '../src/modules/escalation/models/EscalationCase';
import { EscalationAuditService } from '../src/modules/escalation/services/EscalationAuditService';
import { FileService } from '../src/modules/files/file.service';
import { AppError } from '../src/utils/AppError';

const companyId = new Types.ObjectId().toString();
const userId = new Types.ObjectId().toString();
const caseId = new Types.ObjectId().toString();

const fakeRes = () => {
    const res: any = { locals: {} };
    res.status = vi.fn().mockReturnValue(res);
    res.json = vi.fn().mockReturnValue(res);
    return res;
};
const fakeReq = (): any => ({
    currentUser: { companyId, userId },
    params: { id: caseId },
    file: { originalname: 'note.pdf', mimetype: 'application/pdf', size: 2048, buffer: Buffer.from('x') },
});

describe('Escalation evidence uploads are stored for real', () => {
    beforeEach(() => vi.restoreAllMocks());

    it('stores the file through FileService (limits + plan quota) and links it', async () => {
        const doc: any = { _id: new Types.ObjectId(caseId), supportingEvidence: [], save: vi.fn().mockResolvedValue(undefined) };
        vi.spyOn(EscalationCase, 'findOne').mockResolvedValue(doc);
        vi.spyOn(EscalationAuditService, 'log').mockResolvedValue(undefined as any);
        const storedId = new Types.ObjectId();
        const upload = vi.spyOn(FileService, 'upload').mockResolvedValue({ _id: storedId } as any);

        const res = fakeRes();
        await EscalationController.uploadEvidence(fakeReq(), res);

        expect(upload).toHaveBeenCalledWith(
            expect.objectContaining({ companyId, userId, contextType: 'DOCUMENT', contextId: caseId, folder: 'escalation-evidence' })
        );
        expect(doc.supportingEvidence[0]).toMatchObject({
            fileId: String(storedId),
            fileUrl: `/api/files/${storedId}/download`,
            fileName: 'note.pdf',
        });
        expect(res.status).toHaveBeenCalledWith(200);
    });

    it('a plan storage limit stops the upload with 403 and nothing is recorded', async () => {
        const doc: any = { _id: new Types.ObjectId(caseId), supportingEvidence: [], save: vi.fn() };
        vi.spyOn(EscalationCase, 'findOne').mockResolvedValue(doc);
        vi.spyOn(FileService, 'upload').mockRejectedValue(
            new AppError('Not enough storage on your plan', 403, { code: 'PLAN_LIMIT_REACHED' })
        );

        const res = fakeRes();
        await EscalationController.uploadEvidence(fakeReq(), res);

        expect(res.status).toHaveBeenCalledWith(403);
        expect(doc.supportingEvidence).toHaveLength(0);
        expect(doc.save).not.toHaveBeenCalled();
    });
});
