import { Purchase, PurchaseStatus } from 'src/purchase/domain/Purchase';

export interface NewPurchase {
  userId: string;
  eventId: string;
  sectorId: string;
  quantity: number;
  amountCents: number;
  idempotencyKey: string;
  requestHash: string;
  expiresAt: Date;
  createdAt: Date;
}

/** Puerto de persistencia de compras: operaciones ATÓMICAS, nunca leer → modificar → guardar. */
export abstract class PurchaseRepository {
  /**
   * Inserta la compra RESERVED si no choca con otra compra activa de la cuenta ni con la misma
   * Idempotency-Key. Devuelve null si chocó (ON CONFLICT DO NOTHING: no aborta la transacción).
   */
  abstract insertIfNoConflict(input: NewPurchase): Promise<Purchase | null>;
  abstract findByIdempotencyKey(userId: string, idempotencyKey: string): Promise<(Purchase & { requestHash: string }) | null>;
  abstract findActive(userId: string, eventId: string): Promise<Purchase | null>;
  /** Entradas que cuentan para el límite por cuenta (reservadas, en pago, pagas o emitidas). */
  abstract countHeldTickets(userId: string, eventId: string): Promise<number>;
  /**
   * Serializa, hasta el fin de la transacción, todo lo que cambia las entradas retenidas por
   * una cuenta en un evento (reserva nueva y re-reserva por pago tardío). Sin esto, dos
   * transacciones concurrentes validan el límite sin ver la fila no confirmada de la otra.
   */
  abstract lockAccount(userId: string, eventId: string): Promise<void>;
  abstract findById(id: string): Promise<Purchase | null>;
  /** Lee la compra bloqueando su fila: serializa la aplicación de pagos sobre la misma compra. */
  abstract findByIdForUpdate(id: string): Promise<Purchase | null>;
  /** UPDATE ... WHERE status = from. false = otro proceso ya la movió. */
  abstract transition(id: string, from: PurchaseStatus, to: PurchaseStatus): Promise<boolean>;
  /**
   * Compras en `status` con expires_at <= now, las más viejas primero, como máximo `limit`.
   * Excluye las que tienen un intento de creación de pago en curso (lease vigente).
   */
  abstract findDueForExpiration(status: PurchaseStatus.RESERVED | PurchaseStatus.PAYMENT_PENDING, now: Date, limit: number): Promise<Purchase[]>;
  /**
   * Transición condicional a EXPIRED: solo si sigue en `from` y venció (expires_at <= now).
   * false = otro proceso la movió antes (p. ej. un pago aprobado): no se libera stock.
   */
  abstract expire(id: string, from: PurchaseStatus, now: Date): Promise<boolean>;
  /**
   * Candidatas del reconciliador: PAYMENT_PENDING o EXPIRED creadas desde `since`, con pago
   * iniciado o registrado; primero las que hace más que no se consultan.
   */
  abstract findReconcilable(since: Date, limit: number): Promise<Purchase[]>;
  abstract markReconciled(id: string, at: Date): Promise<void>;
  /**
   * Claim de StartPayment: RESERVED → PAYMENT_PENDING solo si no venció, extendiendo expires_at
   * hasta created_at + max_hold_minutes del evento y tomando el lease de intento de pago.
   * null = no se pudo (otro dispositivo ganó, o venció).
   */
  abstract claimForPayment(id: string, now: Date, leaseUntil: Date): Promise<Purchase | null>;
  /** Toma el lease de intento de pago de una compra PAYMENT_PENDING vigente. false = otro lo tiene. */
  abstract acquirePaymentAttempt(id: string, now: Date, leaseUntil: Date): Promise<boolean>;
  abstract releasePaymentAttempt(id: string, leaseUntil: Date): Promise<void>;
}
