import { OutboxMessageType, OutboxRepository } from '../../application/ports/repositories';
import { Queryable } from './queryable';

export class PgOutboxRepository implements OutboxRepository {
  constructor(private readonly db: Queryable) {}

  async enqueue(m: { type: OutboxMessageType; purchaseId: string; paymentId: string; dedupeKey: string }): Promise<boolean> {
    const { rowCount } = await this.db.query(
      `INSERT INTO outbox (type, purchase_id, payment_id, dedupe_key) VALUES ($1, $2, $3, $4)
       ON CONFLICT (dedupe_key) DO NOTHING`,
      [m.type, m.purchaseId, m.paymentId, m.dedupeKey],
    );
    return rowCount === 1;
  }
}
