import { Schema, Types, model } from 'mongoose';

export interface ISsoConnection {
    companyId: Types.ObjectId;
    protocol: 'OIDC' | 'SAML';
    enabled: boolean;
    /** Members whose email belongs to a proven domain can no longer use a password. Admins always can. */
    required: boolean;
    domains: { name: string; token: string; verifiedAt: Date | null }[];
    oidc: { issuer: string; clientId: string; clientSecretEncrypted?: string } | null;
    saml: { entryPoint: string; idpEntityId: string; certificate: string } | null;
    lastLoginAt: Date | null;
    updatedAt?: Date;
}
const connectionSchema = new Schema<ISsoConnection>(
    {
        companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true, unique: true },
        protocol: { type: String, enum: ['OIDC', 'SAML'], default: 'OIDC' },
        enabled: { type: Boolean, default: false },
        required: { type: Boolean, default: false },
        domains: {
            type: [new Schema({ name: { type: String, required: true }, token: { type: String, required: true }, verifiedAt: { type: Date, default: null } }, { _id: false })],
            default: [],
        },
        oidc: { type: new Schema({ issuer: String, clientId: String, clientSecretEncrypted: String }, { _id: false }), default: null },
        saml: { type: new Schema({ entryPoint: String, idpEntityId: String, certificate: String }, { _id: false }), default: null },
        lastLoginAt: { type: Date, default: null },
    },
    { timestamps: true }
);
connectionSchema.index({ 'domains.name': 1 });
export const SsoConnection = model<ISsoConnection>('SsoConnection', connectionSchema);

/** One domain belongs to one company: the unique _id decides when two prove it at the same moment. */
export interface ISsoDomain { _id: string; companyId: Types.ObjectId }
export const SsoDomain = model<ISsoDomain>('SsoDomain', new Schema<ISsoDomain>(
    { _id: { type: String, required: true }, companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true, index: true } },
    { timestamps: true }
));

/** One sign-in on its way through the company's login page. Only hashes of the values that open it. */
export interface ISsoLogin {
    companyId: Types.ObjectId;
    protocol: 'OIDC' | 'SAML';
    stateHash: string;
    verifierHash: string;
    returnBase: string;
    nonce: string;
    pkceVerifier: string;
    samlRequestId: string;
    status: 'STARTED' | 'CHECKING' | 'READY' | 'USED';
    codeHash: string | null;
    userId: Types.ObjectId | null;
    expiresAt: Date;
}
const loginSchema = new Schema<ISsoLogin>(
    {
        companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true },
        protocol: { type: String, required: true },
        stateHash: { type: String, required: true, unique: true },
        verifierHash: { type: String, required: true },
        returnBase: { type: String, required: true },
        nonce: { type: String, default: '' },
        pkceVerifier: { type: String, default: '' },
        samlRequestId: { type: String, default: '' },
        status: { type: String, default: 'STARTED' },
        codeHash: { type: String, default: null, index: true },
        userId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        expiresAt: { type: Date, required: true, index: { expires: 0 } },
    },
    { timestamps: true }
);
export const SsoLogin = model<ISsoLogin>('SsoLogin', loginSchema);
