import { SectorForReservation, SectorRepository } from 'src/purchase/domain/SectorRepository';
import { Queryable } from 'src/shared/infrastructure/persistence/Queryable';

export class PgSectorRepository implements SectorRepository {
  constructor(private readonly db: Queryable) {}

  async findForReservation(sectorId: string): Promise<SectorForReservation | null> {
    const { rows } = await this.db.query(
      `SELECT s.id, s.event_id, s.price_cents, s.available,
              e.max_tickets_per_account, e.reservation_ttl_minutes
         FROM sectors s JOIN events e ON e.id = s.event_id
        WHERE s.id = $1`,
      [sectorId],
    );
    const r = rows[0];
    return r
      ? {
          id: r.id,
          eventId: r.event_id,
          priceCents: r.price_cents,
          available: r.available,
          maxTicketsPerAccount: r.max_tickets_per_account,
          reservationTtlMinutes: r.reservation_ttl_minutes,
        }
      : null;
  }

  async tryReserve(sectorId: string, quantity: number): Promise<boolean> {
    // Decremento atómico: la condición y la resta ocurren en la misma sentencia.
    // Si dos transacciones compiten, la segunda espera el lock de fila y re-evalúa `available >= $2`.
    const { rowCount } = await this.db.query(
      `UPDATE sectors SET available = available - $2 WHERE id = $1 AND available >= $2`,
      [sectorId, quantity],
    );
    return rowCount === 1;
  }

  async release(sectorId: string, quantity: number): Promise<void> {
    await this.db.query(`UPDATE sectors SET available = available + $2 WHERE id = $1`, [sectorId, quantity]);
  }
}
