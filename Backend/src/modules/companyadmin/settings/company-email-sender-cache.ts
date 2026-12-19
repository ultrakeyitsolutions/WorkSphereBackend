/**
 * Caches for resolved company email senders and their pooled SMTP transports.
 * Kept in its own module so both CompanyEmailService and CompanyEmailEntitlementService
 * (plan / subscription changes) can invalidate it without a circular import.
 */
import type { Transporter } from 'nodemailer';

export const SENDER_CACHE_TTL_MS = 60 * 1000;

export const senderCache = new Map<string, { sender: unknown; expiresAt: number }>();
/** Pooled SMTP transports per company, rebuilt only when the credentials change. */
export const transportCache = new Map<string, { key: string; transporter: Transporter }>();
/** Last delivery failure per company (diagnostics shown in settings). */
export const lastDeliveryErrors = new Map<string, { at: Date; message: string; code: string | null }>();

export const invalidateCompanySenderCache = (companyId?: string | null): void => {
    if (!companyId) {
        senderCache.clear();
        transportCache.forEach((t) => t.transporter.close?.());
        transportCache.clear();
        lastDeliveryErrors.clear();
        return;
    }
    const id = String(companyId);
    senderCache.delete(id);
    transportCache.get(id)?.transporter.close?.();
    transportCache.delete(id);
    lastDeliveryErrors.delete(id);
};
