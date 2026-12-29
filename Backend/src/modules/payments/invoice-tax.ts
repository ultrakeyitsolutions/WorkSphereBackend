import { env } from '../../config/env';

export const GSTIN_RE = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
let warned = false;

/** Seller and tax details as they were when a payment succeeded. Amounts are in minor units. */
export interface TaxSnapshot {
    sellerName: string;
    sellerAddress: string | null;
    gstin: string;
    ratePercent: number;
    taxableAmount: number;
    taxAmount: number;
}

/**
 * GST contained in a payment. Plan prices are charged as they are, so any GST is inside the amount.
 * Null when no valid GSTIN and rate are configured, or the payment is not in INR: the customer then
 * gets a plain payment receipt, never a made-up GST number or tax line.
 */
export function taxSnapshotFor(amount: number, currency: string): TaxSnapshot | null {
    const { BILLING_GSTIN: gstin, BILLING_GST_RATE: rate } = env;
    if (!gstin || amount <= 0 || currency.toUpperCase() !== 'INR') return null;
    if (!GSTIN_RE.test(gstin) || !(rate > 0 && rate < 100)) {
        if (!warned) console.error('[Billing] BILLING_GSTIN or BILLING_GST_RATE is not valid, so invoices show no GST.');
        warned = true;
        return null;
    }
    const taxableAmount = Math.round((amount * 100) / (100 + rate));
    return {
        sellerName: env.BILLING_SELLER_NAME,
        sellerAddress: env.BILLING_SELLER_ADDRESS || null,
        gstin,
        ratePercent: rate,
        taxableAmount,
        taxAmount: amount - taxableAmount,
    };
}
