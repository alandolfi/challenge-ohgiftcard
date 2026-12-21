import { Purchase } from '../../domain/purchase';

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
}
