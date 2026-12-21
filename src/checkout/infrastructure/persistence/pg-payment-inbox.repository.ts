import { PaymentInboxRepository, PaymentNotificationSource } from '../../application/ports/repositories';
import { Queryable } from './queryable';

export class PgPaymentInboxRepository implements PaymentInboxRepository {
  constructor(private readonly db: Queryable) {}

  async record(paymentId: string, paymentStatus: string, source: PaymentNotificationSource): Promise<void> {
    await this.db.query(
      `INSERT INTO payment_inbox (payment_id, payment_status, source) VALUES ($1, $2, $3)
       ON CONFLICT (payment_id, payment_status) DO NOTHING`,
      [paymentId, paymentStatus, source],
    );
  }
}
