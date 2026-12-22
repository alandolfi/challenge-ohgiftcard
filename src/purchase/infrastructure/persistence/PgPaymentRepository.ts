import { NewPayment, PaymentRepository } from 'src/purchase/domain/PaymentRepository';
import { Payment, PaymentStatus } from 'src/purchase/domain/Payment';
import { Queryable } from 'src/shared/infrastructure/persistence/Queryable';

const COLUMNS = `payment_id, purchase_id, amount_cents, status, won, checkout_url`;

function toPayment(r: any): Payment {
  return {
    paymentId: r.payment_id,
    purchaseId: r.purchase_id,
    amountCents: r.amount_cents,
    status: r.status,
    won: r.won,
    checkoutUrl: r.checkout_url,
  };
}

export class PgPaymentRepository implements PaymentRepository {
  constructor(private readonly db: Queryable) {}

  async insertIfAbsent(p: NewPayment): Promise<boolean> {
    // El webhook puede llegar antes de que StartPayment registre el pago (o después de un timeout):
    // quien llegue primero lo inserta, el otro no hace nada.
    const { rowCount } = await this.db.query(
      `INSERT INTO payments (payment_id, purchase_id, amount_cents, status, checkout_url)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (payment_id) DO NOTHING`,
      [p.paymentId, p.purchaseId, p.amountCents, p.status, p.checkoutUrl],
    );
    return rowCount === 1;
  }

  async findById(paymentId: string): Promise<Payment | null> {
    const { rows } = await this.db.query(`SELECT ${COLUMNS} FROM payments WHERE payment_id = $1`, [paymentId]);
    return rows[0] ? toPayment(rows[0]) : null;
  }

  async findByPurchase(purchaseId: string): Promise<Payment[]> {
    const { rows } = await this.db.query(
      `SELECT ${COLUMNS} FROM payments WHERE purchase_id = $1 ORDER BY created_at, payment_id`,
      [purchaseId],
    );
    return rows.map(toPayment);
  }

  async transition(paymentId: string, from: readonly PaymentStatus[], to: PaymentStatus): Promise<boolean> {
    const { rowCount } = await this.db.query(
      `UPDATE payments SET status = $3, won = won OR $3 = '${PaymentStatus.APPROVED}', updated_at = now()
        WHERE payment_id = $1 AND status = ANY($2)`,
      [paymentId, from, to],
    );
    return rowCount === 1;
  }
}
