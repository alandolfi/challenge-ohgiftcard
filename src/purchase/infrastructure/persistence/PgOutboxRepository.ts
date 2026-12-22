import {
  ClaimedOutboxMessage,
  NewOutboxMessage,
  OutboxRepository,
  OutboxRetry,
  OutboxStatus,
} from 'src/purchase/domain/OutboxRepository';
import { Queryable } from 'src/shared/infrastructure/persistence/Queryable';

function toClaimed(r: any): ClaimedOutboxMessage {
  return {
    id: String(r.id),
    type: r.type,
    purchaseId: r.purchase_id,
    paymentId: r.payment_id,
    attempts: r.attempts,
    hadAmbiguousAttempt: r.had_ambiguous_attempt,
    createdAt: r.created_at,
    leaseToken: r.lease_token,
  };
}

/** Condición de "el lease sigue siendo mío": la cumple a lo sumo un worker por mensaje. */
const OWNED = `id = $1 AND lease_token = $2 AND status = '${OutboxStatus.PENDING}'`;

export class PgOutboxRepository implements OutboxRepository {
  constructor(private readonly db: Queryable) {}

  async enqueue(m: NewOutboxMessage): Promise<boolean> {
    const { rowCount } = await this.db.query(
      `INSERT INTO outbox (type, purchase_id, payment_id, dedupe_key, created_at, next_attempt_at)
       VALUES ($1, $2, $3, $4, $5, $5)
       ON CONFLICT (dedupe_key) DO NOTHING`,
      [m.type, m.purchaseId, m.paymentId, m.dedupeKey, m.now],
    );
    return rowCount === 1;
  }

  async claimDue(now: Date, leaseUntil: Date, limit: number): Promise<ClaimedOutboxMessage[]> {
    // SKIP LOCKED: un worker no espera filas que otro está tomando. En READ COMMITTED, si otro worker
    // ya confirmó su claim sobre una fila, FOR UPDATE re-evalúa el WHERE sobre la versión nueva
    // (locked_until > now) y la descarta: nunca hay dos dueños con lease vigente.
    const { rows } = await this.db.query(
      `UPDATE outbox o
          SET locked_until = $2, lease_token = gen_random_uuid()
         FROM (SELECT id FROM outbox
                WHERE status = '${OutboxStatus.PENDING}' AND next_attempt_at <= $1
                  AND (locked_until IS NULL OR locked_until <= $1)
                ORDER BY next_attempt_at, id
                LIMIT $3
                FOR UPDATE SKIP LOCKED) due
        WHERE o.id = due.id
        RETURNING o.id, o.type, o.purchase_id, o.payment_id, o.attempts, o.had_ambiguous_attempt,
                  o.created_at, o.lease_token`,
      [now, leaseUntil, limit],
    );
    return rows.map(toClaimed).sort((a, b) => Number(a.id) - Number(b.id));
  }

  async renewLease(id: string, leaseToken: string, leaseUntil: Date): Promise<boolean> {
    // Mismo token = nadie lo reclamó (claimDue siempre genera uno nuevo), aunque el lease ya haya vencido.
    const { rowCount } = await this.db.query(`UPDATE outbox SET locked_until = $3 WHERE ${OWNED}`, [id, leaseToken, leaseUntil]);
    return rowCount === 1;
  }

  async markDone(id: string, leaseToken: string, note?: string): Promise<boolean> {
    const { rowCount } = await this.db.query(
      `UPDATE outbox SET status = '${OutboxStatus.DONE}', attempts = attempts + 1, locked_until = NULL, lease_token = NULL,
              last_error = coalesce($3, last_error)
        WHERE ${OWNED}`,
      [id, leaseToken, note ?? null],
    );
    return rowCount === 1;
  }

  async markFailed(id: string, leaseToken: string, lastError: string, ambiguous: boolean): Promise<boolean> {
    const { rowCount } = await this.db.query(
      `UPDATE outbox SET status = '${OutboxStatus.FAILED}', attempts = attempts + 1, locked_until = NULL, lease_token = NULL,
              last_error = $3, had_ambiguous_attempt = had_ambiguous_attempt OR $4
        WHERE ${OWNED}`,
      [id, leaseToken, lastError, ambiguous],
    );
    return rowCount === 1;
  }

  async scheduleRetry(id: string, leaseToken: string, retry: OutboxRetry): Promise<number | null> {
    const { rows } = await this.db.query(
      `UPDATE outbox SET attempts = attempts + 1, locked_until = NULL, lease_token = NULL,
              next_attempt_at = $3, last_error = $4, had_ambiguous_attempt = had_ambiguous_attempt OR $5
        WHERE ${OWNED}
        RETURNING attempts`,
      [id, leaseToken, retry.nextAttemptAt, retry.lastError, retry.ambiguous],
    );
    return rows[0] ? rows[0].attempts : null;
  }
}
