import { NewPurchase, PurchaseRepository } from '../../application/ports/repositories';
import { HELD_STATUSES, Purchase } from '../../domain/purchase';
import { Queryable } from './queryable';

const COLUMNS = `id, user_id, event_id, sector_id, quantity, amount_cents, status, expires_at, created_at, request_hash`;

function toPurchase(r: any): Purchase {
  return {
    id: r.id,
    userId: r.user_id,
    eventId: r.event_id,
    sectorId: r.sector_id,
    quantity: r.quantity,
    amountCents: r.amount_cents,
    status: r.status,
    expiresAt: r.expires_at,
    createdAt: r.created_at,
  };
}

export class PgPurchaseRepository implements PurchaseRepository {
  constructor(private readonly db: Queryable) {}

  async insertIfNoConflict(p: NewPurchase): Promise<Purchase | null> {
    // ON CONFLICT DO NOTHING sin target cubre la Idempotency-Key y el índice parcial de compra activa.
    // Si otra transacción está insertando la fila en conflicto, Postgres espera a que termine.
    const { rows } = await this.db.query(
      `INSERT INTO purchases
         (user_id, event_id, sector_id, quantity, amount_cents, status, idempotency_key, request_hash, expires_at)
       VALUES ($1, $2, $3, $4, $5, 'RESERVED', $6, $7, $8)
       ON CONFLICT DO NOTHING
       RETURNING ${COLUMNS}`,
      [p.userId, p.eventId, p.sectorId, p.quantity, p.amountCents, p.idempotencyKey, p.requestHash, p.expiresAt],
    );
    return rows[0] ? toPurchase(rows[0]) : null;
  }

  async findByIdempotencyKey(userId: string, key: string) {
    const { rows } = await this.db.query(
      `SELECT ${COLUMNS} FROM purchases WHERE user_id = $1 AND idempotency_key = $2`,
      [userId, key],
    );
    return rows[0] ? { ...toPurchase(rows[0]), requestHash: rows[0].request_hash as string } : null;
  }

  async findActive(userId: string, eventId: string): Promise<Purchase | null> {
    const { rows } = await this.db.query(
      `SELECT ${COLUMNS} FROM purchases
        WHERE user_id = $1 AND event_id = $2 AND status IN ('RESERVED','PAYMENT_PENDING')`,
      [userId, eventId],
    );
    return rows[0] ? toPurchase(rows[0]) : null;
  }

  async countHeldTickets(userId: string, eventId: string): Promise<number> {
    const { rows } = await this.db.query(
      `SELECT coalesce(sum(quantity), 0)::int AS n FROM purchases
        WHERE user_id = $1 AND event_id = $2 AND status = ANY($3)`,
      [userId, eventId, HELD_STATUSES],
    );
    return rows[0].n;
  }
}
