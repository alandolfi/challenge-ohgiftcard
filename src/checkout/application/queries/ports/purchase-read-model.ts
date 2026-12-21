/**
 * Puerto de lectura (lado query de CQRS liviano, S17): SELECT directo a DTO, sin entidades de
 * dominio ni UnitOfWork. Lee de la base principal (read-your-writes): el front hace polling justo
 * después de cada command y tiene que ver su propio cambio.
 */
export interface PurchasePaymentView {
  paymentId: string;
  status: string;
  checkoutUrl: string | null;
}

export interface PurchaseStatusView {
  purchaseId: string;
  status: string;
  sectorId: string;
  quantity: number;
  amountCents: number;
  expiresAt: Date;
  /**
   * Pago "actual" de la compra: el ganador (`won`, el que la pagó, aunque después se haya
   * reembolsado) si existe; si no, el más reciente. Un pago extra en reembolso nunca tapa al
   * ganador. `null` si todavía no se inició el pago.
   */
  payment: PurchasePaymentView | null;
}

export interface PurchaseReadModel {
  /** `null` si no existe o no es de `userId` (no se distingue: no revela ids ajenos). */
  findStatusForOwner(purchaseId: string, userId: string): Promise<PurchaseStatusView | null>;
}

export const PURCHASE_READ_MODEL = Symbol('PurchaseReadModel');
