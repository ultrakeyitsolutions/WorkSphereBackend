export interface CreateOrderParams {
    receipt: string; // Internal attempt ID or reference
    amount: number; // in minor units
    currency: string;
    notes?: Record<string, string>;
    idempotencyKey?: string;
    /** Capture the payment without a separate call (required for automatic renewal charges). */
    autoCapture?: boolean;
    /** Present when this payment also authorises automatic renewals. */
    mandate?: { customerId: string; method: 'card' | 'upi'; maxAmount: number; expireAt: Date };
}

export interface CreateCustomerParams {
    name: string;
    email?: string;
    contact?: string;
    notes?: Record<string, string>;
}

export interface ChargeTokenParams {
    email: string;
    contact: string;
    amount: number; // minor units, equal to the order amount
    currency: string;
    orderId: string;
    customerId: string;
    tokenId: string;
    method: 'card' | 'upi';
    description?: string;
    notes?: Record<string, string>;
}

export interface GatewayOrderResult {
    providerOrderId: string;
    amount: number;
    currency: string;
    status: string;
    receipt: string;
    raw: Record<string, any>;
}

export interface VerifySignatureParams {
    providerOrderId: string;
    providerPaymentId: string;
    signature: string;
}

export interface GatewayPaymentResult {
    providerPaymentId: string;
    providerOrderId?: string | null;
    amount: number;
    currency: string;
    status: 'captured' | 'authorized' | 'failed' | 'refunded' | string;
    method?: string;
    /** Mandate created or used by this payment. */
    tokenId?: string | null;
    email?: string | null;
    contact?: string | null;
    errorCode?: string | null;
    errorDescription?: string | null;
    errorSource?: string | null;
    errorStep?: string | null;
    errorReason?: string | null;
    raw: Record<string, any>;
}

export interface RefundParams {
    providerPaymentId: string;
    amount?: number; // minor units (optional for full refund)
    notes?: Record<string, string>;
}

export interface GatewayRefundResult {
    providerRefundId: string;
    providerPaymentId: string;
    amount: number;
    status: string;
    raw: Record<string, any>;
}

export interface CreateSubscriptionParams {
    planId: string;
    totalCount: number;
    quantity?: number;
    customerNotify?: 0 | 1;
    notes?: Record<string, string>;
}

export interface GatewaySubscriptionResult {
    providerSubscriptionId: string;
    planId: string;
    status: string;
    currentStart?: Date;
    currentEnd?: Date;
    raw: Record<string, any>;
}

export interface IPaymentGatewayAdapter {
    readonly providerName: string;
    readonly environment: 'test' | 'live';

    createOrder(params: CreateOrderParams): Promise<GatewayOrderResult>;
    verifyPaymentSignature(params: VerifySignatureParams): boolean;
    verifyWebhookSignature(rawBody: Buffer | string, signature: string): boolean;
    fetchPayment(providerPaymentId: string): Promise<GatewayPaymentResult>;
    fetchOrderPayments(providerOrderId: string): Promise<GatewayPaymentResult[]>;
    refundPayment(params: RefundParams): Promise<GatewayRefundResult>;
    createSubscription?(params: CreateSubscriptionParams): Promise<GatewaySubscriptionResult>;
    cancelSubscription?(providerSubscriptionId: string): Promise<boolean>;
    createCustomer?(params: CreateCustomerParams): Promise<string>;
    chargeToken?(params: ChargeTokenParams): Promise<{ providerPaymentId: string }>;
    cancelToken?(customerId: string, tokenId: string): Promise<void>;
}
