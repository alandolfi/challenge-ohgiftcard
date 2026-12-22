/**
 * Ciclo de vida de un COBRO (tabla `payments`, fuente de verdad del dinero; plan §3).
 *
 *   CREATED ──aprobado y gana──▶ APPROVED ──no-emisión confirmada──▶ REFUND_PENDING ──▶ REFUNDED
 *   CREATED ──rechazado──▶ REJECTED
 *   CREATED / REJECTED ──aprobado pero no puede ganar (extra, tardío sin stock/límite, monto inválido)──▶ REFUND_PENDING
 *
 * Un pago extra aprobado NUNCA pasa por APPROVED: va directo a REFUND_PENDING (S23).
 */
export enum PaymentStatus {
  CREATED = 'CREATED',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
  REFUND_PENDING = 'REFUND_PENDING',
  REFUNDED = 'REFUNDED',
}

const TRANSITIONS: Record<PaymentStatus, readonly PaymentStatus[]> = {
  [PaymentStatus.CREATED]: [PaymentStatus.APPROVED, PaymentStatus.REJECTED, PaymentStatus.REFUND_PENDING],
  // La pasarela re-consultada manda: un pago rechazado que luego aparece aprobado se procesa.
  [PaymentStatus.REJECTED]: [PaymentStatus.APPROVED, PaymentStatus.REFUND_PENDING],
  [PaymentStatus.APPROVED]: [PaymentStatus.REFUND_PENDING],
  [PaymentStatus.REFUND_PENDING]: [PaymentStatus.REFUNDED],
  [PaymentStatus.REFUNDED]: [],
};

/** Estados desde los que se puede pasar a `to`. Se usan como `WHERE status = ANY(from)`. */
export function sourcesOf(to: PaymentStatus): PaymentStatus[] {
  return (Object.keys(TRANSITIONS) as PaymentStatus[]).filter((from) => TRANSITIONS[from].includes(to));
}

/** Estados que ya resolvieron el destino del dinero de un pago aprobado. */
export const SETTLED_PAYMENT_STATUSES: readonly PaymentStatus[] = [PaymentStatus.APPROVED, PaymentStatus.REFUND_PENDING, PaymentStatus.REFUNDED];

export interface Payment {
  paymentId: string;
  /** null solo para un pago aprobado huérfano (su referencia no corresponde a ninguna compra). */
  purchaseId: string | null;
  /** Fue (o es) el pago ganador APPROVED de su compra. */
  won: boolean;
  amountCents: number;
  status: PaymentStatus;
  checkoutUrl: string | null;
}
