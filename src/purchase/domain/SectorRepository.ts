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

export abstract class SectorRepository {
  /** Lectura sin lock: sirve para el chequeo previo barato de sold-out. */
  abstract findForReservation(sectorId: string): Promise<SectorForReservation | null>;
  /** Descuenta stock solo si alcanza (UPDATE condicional). false = no hay stock suficiente. */
  abstract tryReserve(sectorId: string, quantity: number): Promise<boolean>;
  abstract release(sectorId: string, quantity: number): Promise<void>;
}
