import type { Request } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../utils/AppError';
import { AuditLogService } from '../audit-logs/audit-log.service';
import { AuditAction } from '../audit-logs/audit-log.types';
import { Company } from '../super-admin/companies/company.model';
import { User } from '../users/user.model';
import { ILegalDocument, LEGAL_KINDS, LegalAcceptance, LegalDocument, LegalKind } from './legal.model';

export const legalDraftSchema = z
    .object({
        title: z.string().trim().min(1, 'Enter a title').max(150),
        body: z.string().trim().min(1, 'Enter the text').max(80_000, 'Use at most 80,000 characters'),
        summary: z.string().trim().max(1000).default(''),
        mustAccept: z.boolean(),
    })
    .strict();
export const legalAcceptSchema = z.object({ documentIds: z.array(z.string().regex(/^[a-f0-9]{24}$/i)).min(1).max(LEGAL_KINDS.length) }).strict();

const LABEL: Record<LegalKind, string> = { TERMS: 'Terms of service', PRIVACY: 'Privacy policy' };
const CACHE_MS = 60_000;
let cache: { at: number; docs: ILegalDocument[] } | null = null;

export const legalKind = (value: unknown): LegalKind => {
    const kind = String(value ?? '').toUpperCase();
    if (!(LEGAL_KINDS as readonly string[]).includes(kind)) throw AppError.notFound('Document not found');
    return kind as LegalKind;
};

export class LegalService {
    /** Every published version, newest first. Asked on each page load, so kept for a minute. */
    private static async published(): Promise<ILegalDocument[]> {
        if (cache && Date.now() - cache.at < CACHE_MS) return cache.docs;
        const docs = await LegalDocument.find({ status: 'PUBLISHED' }).select('-body').sort({ version: -1 }).lean();
        cache = { at: Date.now(), docs };
        return docs;
    }
    static clearCache() {
        cache = null;
    }

    /** The versions in force, without their text. */
    static async current() {
        const docs = await this.published();
        return LEGAL_KINDS.flatMap((kind) => {
            const d = docs.find((x) => x.kind === kind);
            return d ? [{ id: String(d._id), kind, title: d.title, version: d.version, summary: d.summary, publishedAt: d.publishedAt }] : [];
        });
    }

    static async text(kind: LegalKind) {
        const d = await LegalDocument.findOne({ kind, status: 'PUBLISHED' }).sort({ version: -1 }).lean();
        if (!d) throw AppError.notFound(`The ${LABEL[kind].toLowerCase()} is not published yet.`);
        return { kind, title: d.title, body: d.body, version: d.version, publishedAt: d.publishedAt };
    }

    /** What this person still has to accept: the newest text, if they accepted nothing since the last one that needs it. */
    static async pending(userId: string) {
        const docs = await this.published();
        const needed = new Map(LEGAL_KINDS.map((kind) => [kind, docs.find((d) => d.kind === kind && d.mustAccept)?.version ?? 0]));
        if (![...needed.values()].some(Boolean)) return [];
        const accepted = await LegalAcceptance.find({ userId }).select('kind version').lean();
        const highest = (kind: LegalKind) => Math.max(0, ...accepted.filter((a) => a.kind === kind).map((a) => a.version));
        return (await this.current()).filter((d) => highest(d.kind) < needed.get(d.kind)!).map((d) => ({ ...d, firstTime: highest(d.kind) === 0 }));
    }

    /** Only versions in force count: an old open page can't accept a text that was replaced. */
    static async accept(userId: string, documentIds: string[], companyId: string | null, req?: Request): Promise<void> {
        const docs = (await this.current()).filter((d) => documentIds.includes(d.id));
        if (docs.length !== new Set(documentIds).size) throw AppError.conflict('A newer version was published. Reload the page to read it.');
        const [user, company] = await Promise.all([
            User.findById(userId).select('email').lean(),
            companyId ? Company.findById(companyId).select('name').lean() : null,
        ]);
        for (const d of docs) {
            await LegalAcceptance.updateOne(
                { userId, kind: d.kind, version: d.version },
                {
                    $setOnInsert: {
                        email: user?.email ?? '', atCompany: companyId ? new Types.ObjectId(companyId) : null, companyName: (company as any)?.name ?? null,
                        documentId: new Types.ObjectId(d.id), acceptedAt: new Date(), ip: req?.ip ?? null, userAgent: String(req?.headers['user-agent'] ?? '').slice(0, 300) || null,
                    },
                },
                { upsert: true }
            );
        }
    }

    // ── Platform team ─────────────────────────────────────────────────────────

    static async overview() {
        const [docs, counts, people] = await Promise.all([
            LegalDocument.find({}).sort({ version: -1 }).lean(),
            LegalAcceptance.aggregate([{ $group: { _id: '$documentId', count: { $sum: 1 } } }]),
            User.countDocuments({ companyId: { $ne: null }, status: 'ACTIVE', isDeleted: { $ne: true } }),
        ]);
        const accepted = new Map(counts.map((c: any) => [String(c._id), c.count as number]));
        return LEGAL_KINDS.map((kind) => {
            const own = docs.filter((d) => d.kind === kind);
            const draft = own.find((d) => d.status === 'DRAFT');
            const text = (d: ILegalDocument) => ({ title: d.title, body: d.body, summary: d.summary, mustAccept: d.mustAccept, updatedAt: d.updatedAt });
            return {
                kind, name: LABEL[kind], people,
                draft: draft ? text(draft) : null,
                versions: own.filter((d) => d.status === 'PUBLISHED').map((d) => ({ ...text(d), id: String(d._id), version: d.version, publishedAt: d.publishedAt, accepted: accepted.get(String(d._id)) ?? 0 })),
            };
        });
    }

    static async saveDraft(kind: LegalKind, input: z.infer<typeof legalDraftSchema>, actorId: string) {
        await LegalDocument.updateOne({ kind, version: 0 }, { $set: { ...input, status: 'DRAFT', updatedBy: new Types.ObjectId(actorId) } }, { upsert: true });
        return this.overview();
    }

    static async deleteDraft(kind: LegalKind) {
        await LegalDocument.deleteOne({ kind, version: 0 });
        return this.overview();
    }

    /** Turns the draft into the next version. */
    static async publish(kind: LegalKind, actorId: string) {
        const last = await LegalDocument.findOne({ kind, status: 'PUBLISHED' }).sort({ version: -1 }).select('version').lean();
        const version = (last?.version ?? 0) + 1;
        const doc = await LegalDocument.findOneAndUpdate(
            { kind, version: 0, status: 'DRAFT' },
            { $set: { version, status: 'PUBLISHED', publishedAt: new Date(), updatedBy: new Types.ObjectId(actorId) } },
            { returnDocument: 'after' }
        );
        if (!doc) throw AppError.badRequest('Write a draft first.');
        this.clearCache();
        AuditLogService.log({ action: AuditAction.LEGAL_DOCUMENT_CHANGED, actorId, success: true, description: `${LABEL[kind]} version ${version} published`, metadata: { kind, version, mustAccept: doc.mustAccept } }).catch(() => {});
        return this.overview();
    }

    static acceptances(documentId: string) {
        return LegalAcceptance.find({ documentId }).sort({ acceptedAt: -1 }).lean().cursor({ batchSize: 1000 });
    }
}
