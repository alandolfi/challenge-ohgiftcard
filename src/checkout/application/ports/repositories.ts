import { Payment, PaymentStatus } from '../../domain/payment';
import { Purchase, PurchaseStatus } from '../../domain/purchase';

/**
 * Puertos de persistencia. Exponen operaciones ATÓMICAS (tryReserve, create con conflicto),
 * nunca "leer → modificar en memoria → guardar", que reintroduciría la sobreventa.
 */
export interface SectorForReservation {
  id: string;
  eventId: string;
  priceCents: number;
  available: number;
  maxTicketsPerAccount: number;
  reservationTtlMinutes: number;
}

export interface SectorRepository {
  /** Lectura sin lock: sirve para el chequeo previo barato de sold-out. */
  findForReservation(sectorId: string): Promise<SectorForReservation | null>;
  /** Descuenta stock solo si alcanza (UPDATE condicional). false = no hay stock suficiente. */
  tryReserve(sectorId: string, quantity: number): Promise<boolean>;
  release(sectorId: string, quantity: number): Promise<void>;
}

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

export interface PurchaseRepository {
  /**
   * Inserta la compra RESERVED si no choca con otra compra activa de la cuenta ni con la misma
   * Idempotency-Key. Devuelve null si chocó (ON CONFLICT DO NOTHING: no aborta la transacción).
   */
  insertIfNoConflict(input: NewPurchase): Promise<Purchase | null>;
  findByIdempotencyKey(userId: string, idempotencyKey: string): Promise<(Purchase & { requestHash: string }) | null>;
  findActive(userId: string, eventId: string): Promise<Purchase | null>;
  /** Entradas que cuentan para el límite por cuenta (reservadas, en pago, pagas o emitidas). */
  countHeldTickets(userId: string, eventId: string): Promise<number>;
  /**
   * Serializa, hasta el fin de la transacción, todo lo que cambia las entradas retenidas por
   * una cuenta en un evento (reserva nueva y re-reserva por pago tardío). Sin esto, dos
   * transacciones concurrentes validan el límite sin ver la fila no confirmada de la otra.
   */
  lockAccount(userId: string, eventId: string): Promise<void>;
  findById(id: string): Promise<Purchase | null>;
  /** Lee la compra bloqueando su fila: serializa la aplicación de pagos sobre la misma compra. */
  findByIdForUpdate(id: string): Promise<Purchase | null>;
  /** UPDATE ... WHERE status = from. false = otro proceso ya la movió. */
  transition(id: string, from: PurchaseStatus, to: PurchaseStatus): Promise<boolean>;
  /**
   * Compras en `status` con expires_at <= now, las más viejas primero, como máximo `limit`.
   * Excluye las que tienen un intento de creación de pago en curso (lease vigente).
   */
  findDueForExpiration(status: 'RESERVED' | 'PAYMENT_PENDING', now: Date, limit: number): Promise<Purchase[]>;
  /**
   * Transición condicional a EXPIRED: solo si sigue en `from` y venció (expires_at <= now).
   * false = otro proceso la movió antes (p. ej. un pago aprobado): no se libera stock.
   */
  expire(id: string, from: PurchaseStatus, now: Date): Promise<boolean>;
  /**
   * Candidatas del reconciliador: PAYMENT_PENDING o EXPIRED creadas desde `since`, con pago
   * iniciado o registrado; primero las que hace más que no se consultan.
   */
  findReconcilable(since: Date, limit: number): Promise<Purchase[]>;
  markReconciled(id: string, at: Date): Promise<void>;
  /**
   * Claim de StartPayment: RESERVED → PAYMENT_PENDING solo si no venció, extendiendo expires_at
   * hasta created_at + max_hold_minutes del evento y tomando el lease de intento de pago.
   * null = no se pudo (otro dispositivo ganó, o venció).
   */
  claimForPayment(id: string, now: Date, leaseUntil: Date): Promise<Purchase | null>;
  /** Toma el lease de intento de pago de una compra PAYMENT_PENDING vigente. false = otro lo tiene. */
  acquirePaymentAttempt(id: string, now: Date, leaseUntil: Date): Promise<boolean>;
  releasePaymentAttempt(id: string, leaseUntil: Date): Promise<void>;
}

export interface NewPayment {
  paymentId: string;
  purchaseId: string;
  amountCents: number;
  status: PaymentStatus;
  checkoutUrl: string | null;
}

export interface PaymentRepository {
  /** INSERT ... ON CONFLICT (payment_id) DO NOTHING. false = ya estaba registrado. */
  insertIfAbsent(payment: NewPayment): Promise<boolean>;
  findById(paymentId: string): Promise<Payment | null>;
  findByPurchase(purchaseId: string): Promise<Payment[]>;
  /** UPDATE ... WHERE status = ANY(from). false = ya estaba en otro estado. */
  transition(paymentId: string, from: readonly PaymentStatus[], to: PaymentStatus): Promise<boolean>;
}

export type PaymentNotificationSource = 'webhook' | 'reconciler' | 'expirer';

/** Solo auditoría: no decide nada (el dedupe lo dan las transiciones y outbox.dedupe_key). */
export interface PaymentInboxRepository {
  record(paymentId: string, paymentStatus: string, source: PaymentNotificationSource): Promise<void>;
}

export type OutboxMessageType = 'ISSUE_TICKETS' | 'REFUND_PAYMENT';

export interface OutboxRepository {
  /** INSERT ... ON CONFLICT (dedupe_key) DO NOTHING: encolar dos veces el mismo efecto no lo duplica. */
  enqueue(message: { type: OutboxMessageType; purchaseId: string; paymentId: string; dedupeKey: string }): Promise<boolean>;
}
