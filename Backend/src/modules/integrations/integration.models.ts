import { Schema, Types, model } from 'mongoose';

export const API_SCOPES = ['members:read', 'projects:read', 'tasks:read'] as const;
export type ApiScope = (typeof API_SCOPES)[number];

export interface IApiKey {
    companyId: Types.ObjectId;
    name: string;
    /** The key itself is shown once and never stored. */
    keyHash: string;
    prefix: string;
    scopes: ApiScope[];
    expiresAt: Date | null;
    lastUsedAt: Date | null;
    lastUsedIp: string | null;
    revokedAt: Date | null;
    createdBy: Types.ObjectId;
    createdAt?: Date;
}
const apiKeySchema = new Schema<IApiKey>(
    {
        companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true, index: true },
        name: { type: String, required: true },
        keyHash: { type: String, required: true, unique: true, select: false },
        prefix: { type: String, required: true },
        scopes: { type: [String], enum: API_SCOPES, default: [] },
        expiresAt: { type: Date, default: null },
        lastUsedAt: { type: Date, default: null },
        lastUsedIp: { type: String, default: null },
        revokedAt: { type: Date, default: null },
        createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    },
    { timestamps: true }
);
export const ApiKey = model<IApiKey>('ApiKey', apiKeySchema);

export const WEBHOOK_EVENTS = [
    'task.created', 'task.updated', 'task.completed', 'task.deleted',
    'project.created', 'project.updated', 'project.deleted',
] as const;
export type WebhookEventName = (typeof WEBHOOK_EVENTS)[number];

export interface IWebhookEndpoint {
    companyId: Types.ObjectId;
    url: string;
    description: string;
    events: WebhookEventName[];
    secretEncrypted: string;
    enabled: boolean;
    /** Why WorkSphere turned it off by itself. */
    offReason: string | null;
    /** Since when nothing has been accepted; null while it works. */
    failingSince: Date | null;
    lastSuccessAt: Date | null;
    createdBy: Types.ObjectId;
    createdAt?: Date;
}
const endpointSchema = new Schema<IWebhookEndpoint>(
    {
        companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true, index: true },
        url: { type: String, required: true },
        description: { type: String, default: '' },
        events: { type: [String], enum: WEBHOOK_EVENTS, default: [] },
        secretEncrypted: { type: String, required: true, select: false },
        enabled: { type: Boolean, default: true },
        offReason: { type: String, default: null },
        failingSince: { type: Date, default: null },
        lastSuccessAt: { type: Date, default: null },
        createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    },
    { timestamps: true }
);
export const WebhookEndpoint = model<IWebhookEndpoint>('WebhookEndpoint', endpointSchema);

export interface IWebhookDelivery {
    companyId: Types.ObjectId;
    endpointId: Types.ObjectId;
    event: WebhookEventName | 'ping';
    /** Exactly the text that is sent, so that every try carries the same content. */
    payload: string;
    status: 'PENDING' | 'DELIVERED' | 'FAILED';
    attempts: number;
    nextAttemptAt: Date;
    lastAttemptAt: Date | null;
    responseStatus: number | null;
    error: string | null;
    createdAt?: Date;
}
const deliverySchema = new Schema<IWebhookDelivery>(
    {
        companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true, index: true },
        endpointId: { type: Schema.Types.ObjectId, ref: 'WebhookEndpoint', required: true },
        event: { type: String, required: true },
        payload: { type: String, required: true },
        status: { type: String, enum: ['PENDING', 'DELIVERED', 'FAILED'], default: 'PENDING' },
        attempts: { type: Number, default: 0 },
        nextAttemptAt: { type: Date, default: () => new Date() },
        lastAttemptAt: { type: Date, default: null },
        responseStatus: { type: Number, default: null },
        error: { type: String, default: null },
    },
    { timestamps: true }
);
deliverySchema.index({ status: 1, nextAttemptAt: 1 });
deliverySchema.index({ endpointId: 1, createdAt: -1 });
deliverySchema.index({ createdAt: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 });
export const WebhookDelivery = model<IWebhookDelivery>('WebhookDelivery', deliverySchema);
