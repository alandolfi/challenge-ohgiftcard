import { NewPurchase, PurchaseRepository } from 'src/purchase/domain/PurchaseRepository';
import { HELD_STATUSES, Purchase, PurchaseStatus } from 'src/purchase/domain/Purchase';
import { Queryable } from 'src/shared/infrastructure/persistence/Queryable';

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
         (user_id, event_id, sector_id, quantity, amount_cents, status, idempotency_key, request_hash, expires_at, created_at)
       VALUES ($1, $2, $3, $4, $5, '${PurchaseStatus.RESERVED}', $6, $7, $8, $9)
       ON CONFLICT DO NOTHING
       RETURNING ${COLUMNS}`,
      [p.userId, p.eventId, p.sectorId, p.quantity, p.amountCents, p.idempotencyKey, p.requestHash, p.expiresAt, p.createdAt],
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
        WHERE user_id = $1 AND event_id = $2 AND status IN ('${PurchaseStatus.RESERVED}','${PurchaseStatus.PAYMENT_PENDING}')`,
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

  async lockAccount(userId: string, eventId: string): Promise<void> {
    // Lock consultivo de transacción: se libera solo con COMMIT/ROLLBACK. Una colisión de hash
    // solo serializa de más, nunca de menos.
    await this.db.query(`SELECT pg_advisory_xact_lock(hashtext($1 || ':' || $2))`, [userId, eventId]);
  }

  async findById(id: string): Promise<Purchase | null> {
    const { rows } = await this.db.query(`SELECT ${COLUMNS} FROM purchases WHERE id = $1`, [id]);
    return rows[0] ? toPurchase(rows[0]) : null;
  }

  async findByIdForUpdate(id: string): Promise<Purchase | null> {
    // NO KEY UPDATE: no bloquea los INSERT de payments/outbox que referencian esta compra por FK.
    const { rows } = await this.db.query(`SELECT ${COLUMNS} FROM purchases WHERE id = $1 FOR NO KEY UPDATE`, [id]);
    return rows[0] ? toPurchase(rows[0]) : null;
  }

  async transition(id: string, from: PurchaseStatus, to: PurchaseStatus): Promise<boolean> {
    const { rowCount } = await this.db.query(
      `UPDATE purchases SET status = $3, updated_at = now() WHERE id = $1 AND status = $2`,
      [id, from, to],
    );
    return rowCount === 1;
  }

  async findDueForExpiration(status: PurchaseStatus.RESERVED | PurchaseStatus.PAYMENT_PENDING, now: Date, limit: number): Promise<Purchase[]> {
    const { rows } = await this.db.query(
      `SELECT ${COLUMNS} FROM purchases
        WHERE status = $1 AND expires_at <= $2
          AND (payment_attempt_until IS NULL OR payment_attempt_until <= $2)
        ORDER BY expires_at, id
        LIMIT $3`,
      [status, now, limit],
    );
    return rows.map(toPurchase);
  }

  async expire(id: string, from: PurchaseStatus, now: Date): Promise<boolean> {
    const { rowCount } = await this.db.query(
      `UPDATE purchases SET status = '${PurchaseStatus.EXPIRED}', updated_at = now()
        WHERE id = $1 AND status = $2 AND expires_at <= $3`,
      [id, from, now],
    );
    return rowCount === 1;
  }

  async findReconcilable(since: Date, limit: number): Promise<Purchase[]> {
    const { rows } = await this.db.query(
      `SELECT ${COLUMNS} FROM purchases p
        WHERE p.status IN ('${PurchaseStatus.PAYMENT_PENDING}','${PurchaseStatus.EXPIRED}') AND p.created_at >= $1
          AND (p.payment_started_at IS NOT NULL
               OR EXISTS (SELECT 1 FROM payments pm WHERE pm.purchase_id = p.id))
        ORDER BY p.last_reconciled_at NULLS FIRST, p.created_at, p.id
        LIMIT $2`,
      [since, limit],
    );
    return rows.map(toPurchase);
  }

  async markReconciled(id: string, at: Date): Promise<void> {
    await this.db.query(`UPDATE purchases SET last_reconciled_at = $2 WHERE id = $1`, [id, at]);
  }

  async claimForPayment(id: string, now: Date, leaseUntil: Date): Promise<Purchase | null> {
    // Una sola sentencia: solo un dispositivo gana el claim. La retención total nunca supera
    // created_at + max_hold_minutes (plan §4, S12).
    const { rows } = await this.db.query(
      `UPDATE purchases p
          SET status = '${PurchaseStatus.PAYMENT_PENDING}',
              expires_at = p.created_at + make_interval(mins => e.max_hold_minutes),
              payment_attempt_until = $3,
              payment_started_at = $2,
              updated_at = now()
         FROM events e
        WHERE p.id = $1 AND p.status = '${PurchaseStatus.RESERVED}' AND p.expires_at > $2 AND e.id = p.event_id
        RETURNING ${COLUMNS.split(', ').map((c) => `p.${c}`).join(', ')}`,
      [id, now, leaseUntil],
    );
    return rows[0] ? toPurchase(rows[0]) : null;
  }

  async acquirePaymentAttempt(id: string, now: Date, leaseUntil: Date): Promise<boolean> {
    const { rowCount } = await this.db.query(
      `UPDATE purchases SET payment_attempt_until = $3, updated_at = now()
        WHERE id = $1 AND status = '${PurchaseStatus.PAYMENT_PENDING}' AND expires_at > $2
          AND (payment_attempt_until IS NULL OR payment_attempt_until <= $2)`,
      [id, now, leaseUntil],
    );
    return rowCount === 1;
  }

  async releasePaymentAttempt(id: string, leaseUntil: Date): Promise<void> {
    // Solo libera el lease propio (identificado por su vencimiento).
    await this.db.query(
      `UPDATE purchases SET payment_attempt_until = NULL WHERE id = $1 AND payment_attempt_until = $2`,
      [id, leaseUntil],
    );
  }
}
