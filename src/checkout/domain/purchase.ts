/**
 * Estados de una compra y transiciones válidas (ver docs/plan.md §5).
 *
 *   RESERVED ──inicia pago──▶ PAYMENT_PENDING ──pago aprobado──▶ PAID ──emisión OK──▶ ISSUED
 *   RESERVED / PAYMENT_PENDING ──vence──▶ EXPIRED                       (libera stock)
 *   EXPIRED ──pago tardío + stock + límite──▶ PAID                      (re-reserva)
 *   PAID ──no-emisión confirmada──▶ REFUND_PENDING ──reembolso OK──▶ REFUNDED
 *
 * El dominio decide QUÉ transición es válida; la base garantiza que se aplique UNA sola vez
 * (UPDATE ... WHERE status = <estado esperado>).
 */
export type PurchaseStatus =
  | 'RESERVED'
  | 'PAYMENT_PENDING'
  | 'PAID'
  | 'ISSUED'
  | 'EXPIRED'
  | 'REFUND_PENDING'
  | 'REFUNDED';

const TRANSITIONS: Record<PurchaseStatus, readonly PurchaseStatus[]> = {
  RESERVED: ['PAYMENT_PENDING', 'PAID', 'EXPIRED'],
  PAYMENT_PENDING: ['PAID', 'EXPIRED'],
  EXPIRED: ['PAID'],
  PAID: ['ISSUED', 'REFUND_PENDING'],
  REFUND_PENDING: ['REFUNDED'],
  ISSUED: [],
  REFUNDED: [],
};

export function canTransition(from: PurchaseStatus, to: PurchaseStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function assertTransition(from: PurchaseStatus, to: PurchaseStatus): void {
  if (!canTransition(from, to)) {
    throw new Error(`Invalid purchase transition ${from} -> ${to}`);
  }
}

/** Estados que ocupan stock y bloquean una segunda compra activa de la misma cuenta. */
export const ACTIVE_STATUSES: readonly PurchaseStatus[] = ['RESERVED', 'PAYMENT_PENDING'];

/** Estados cuyas entradas cuentan para el límite por cuenta. */
export const HELD_STATUSES: readonly PurchaseStatus[] = ['RESERVED', 'PAYMENT_PENDING', 'PAID', 'ISSUED'];

export interface Purchase {
  id: string;
  userId: string;
  eventId: string;
  sectorId: string;
  quantity: number;
  amountCents: number;
  status: PurchaseStatus;
  expiresAt: Date;
  createdAt: Date;
}
