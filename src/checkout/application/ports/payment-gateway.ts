/** Estado de un pago según la pasarela (no confundir con nuestro `PaymentStatus`). */
export type GatewayPaymentStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'EXPIRED' | 'REFUNDED';

export interface GatewayPayment {
  paymentId: string;
  /** Referencia propia que mandamos al crear: el id de la compra. */
  reference: string;
  amountCents: number;
  status: GatewayPaymentStatus;
  checkoutUrl: string;
}

export interface CreatePaymentInput {
  amountCents: number;
  reference: string;
  expiresAt: Date;
}

/**
 * Pasarela de pagos (S5). Cualquier método puede fallar o hacer timeout: un timeout al crear
 * NO prueba que el pago no exista (por eso existe `findPaymentsByReference`).
 * Supuesto (plan §13): la referencia no es única en la pasarela.
 */
export interface PaymentGateway {
  createPayment(input: CreatePaymentInput): Promise<{ paymentId: string; checkoutUrl: string }>;
  getPayment(paymentId: string): Promise<GatewayPayment | null>;
  findPaymentsByReference(reference: string): Promise<GatewayPayment[]>;
  /** Idempotente en la pasarela. Lo ejecuta el worker de outbox (T6), nunca un request. */
  refund(paymentId: string): Promise<void>;
}

export const PAYMENT_GATEWAY = Symbol('PaymentGateway');
