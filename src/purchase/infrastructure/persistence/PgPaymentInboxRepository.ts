import { PaymentInboxRepository, PaymentNotificationSource } from 'src/purchase/domain/PaymentInboxRepository';
import { Queryable } from 'src/shared/infrastructure/persistence/Queryable';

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
