import { Schema, Types, model } from 'mongoose';

export const LEGAL_KINDS = ['TERMS', 'PRIVACY'] as const;
export type LegalKind = (typeof LEGAL_KINDS)[number];

/** A published version never changes: people accepted exactly that text. */
export interface ILegalDocument {
    _id: Types.ObjectId;
    kind: LegalKind;
    /** 0 while it is a draft. */
    version: number;
    title: string;
    body: string;
    /** What changed, shown when people are asked to accept. */
    summary: string;
    /** People have to accept this version (or a later one). */
    mustAccept: boolean;
    status: 'DRAFT' | 'PUBLISHED';
    publishedAt: Date | null;
    updatedBy: Types.ObjectId | null;
    updatedAt: Date;
}

const documentSchema = new Schema<ILegalDocument>(
    {
        kind: { type: String, enum: LEGAL_KINDS, required: true },
        version: { type: Number, default: 0 },
        title: { type: String, required: true },
        body: { type: String, required: true },
        summary: { type: String, default: '' },
        mustAccept: { type: Boolean, default: true },
        status: { type: String, enum: ['DRAFT', 'PUBLISHED'], default: 'DRAFT' },
        publishedAt: { type: Date, default: null },
        updatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    },
    { timestamps: true }
);
// One draft per kind (version 0), and no version twice.
documentSchema.index({ kind: 1, version: -1 }, { unique: true });
export const LegalDocument = model<ILegalDocument>('LegalDocument', documentSchema);

export interface ILegalAcceptance {
    userId: Types.ObjectId;
    email: string;
    /** Not called companyId: this proof is kept when a company's data is erased. */
    atCompany: Types.ObjectId | null;
    companyName: string | null;
    kind: LegalKind;
    version: number;
    documentId: Types.ObjectId;
    acceptedAt: Date;
    ip: string | null;
    userAgent: string | null;
}
const acceptanceSchema = new Schema<ILegalAcceptance>({
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    email: { type: String, default: '' },
    atCompany: { type: Schema.Types.ObjectId, ref: 'Company', default: null },
    companyName: { type: String, default: null },
    kind: { type: String, enum: LEGAL_KINDS, required: true },
    version: { type: Number, required: true },
    documentId: { type: Schema.Types.ObjectId, ref: 'LegalDocument', required: true },
    acceptedAt: { type: Date, default: Date.now },
    ip: { type: String, default: null },
    userAgent: { type: String, default: null },
});
acceptanceSchema.index({ userId: 1, kind: 1, version: -1 }, { unique: true });
acceptanceSchema.index({ documentId: 1, acceptedAt: -1 });
export const LegalAcceptance = model<ILegalAcceptance>('LegalAcceptance', acceptanceSchema);
