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
export enum PurchaseStatus {
  RESERVED = 'RESERVED',
  PAYMENT_PENDING = 'PAYMENT_PENDING',
  PAID = 'PAID',
  ISSUED = 'ISSUED',
  EXPIRED = 'EXPIRED',
  REFUND_PENDING = 'REFUND_PENDING',
  REFUNDED = 'REFUNDED',
}

const TRANSITIONS: Record<PurchaseStatus, readonly PurchaseStatus[]> = {
  [PurchaseStatus.RESERVED]: [PurchaseStatus.PAYMENT_PENDING, PurchaseStatus.PAID, PurchaseStatus.EXPIRED],
  [PurchaseStatus.PAYMENT_PENDING]: [PurchaseStatus.PAID, PurchaseStatus.EXPIRED],
  [PurchaseStatus.EXPIRED]: [PurchaseStatus.PAID],
  [PurchaseStatus.PAID]: [PurchaseStatus.ISSUED, PurchaseStatus.REFUND_PENDING],
  [PurchaseStatus.REFUND_PENDING]: [PurchaseStatus.REFUNDED],
  [PurchaseStatus.ISSUED]: [],
  [PurchaseStatus.REFUNDED]: [],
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
export const ACTIVE_STATUSES: readonly PurchaseStatus[] = [PurchaseStatus.RESERVED, PurchaseStatus.PAYMENT_PENDING];

/** Estados cuyas entradas cuentan para el límite por cuenta. */
export const HELD_STATUSES: readonly PurchaseStatus[] = [PurchaseStatus.RESERVED, PurchaseStatus.PAYMENT_PENDING, PurchaseStatus.PAID, PurchaseStatus.ISSUED];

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
