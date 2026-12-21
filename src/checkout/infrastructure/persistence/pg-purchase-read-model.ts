import { Inject, Injectable } from '@nestjs/common';
import { Pool } from 'pg';
import {
  PurchaseReadModel,
  PurchaseStatusView,
} from '../../application/queries/ports/purchase-read-model';
import { PG_POOL } from '../../../shared/db/database.module';

/**
 * SELECT directo a DTO sobre el pool PRINCIPAL (no réplica): read-your-writes para el polling del
 * front. Sin transacción: una sola sentencia ve un snapshot consistente de compra y pago.
 *
 * Pago actual: el ganador (`won`) si existe; si no, el más reciente (`created_at`, desempate por
 * `payment_id`, igual que el orden de `PgPaymentRepository.findByPurchase`).
 */
@Injectable()
export class PgPurchaseReadModel implements PurchaseReadModel {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async findStatusForOwner(purchaseId: string, userId: string): Promise<PurchaseStatusView | null> {
    const { rows } = await this.pool.query(
      `SELECT p.id, p.status, p.sector_id, p.quantity, p.amount_cents, p.expires_at,
              pay.payment_id, pay.status AS payment_status, pay.checkout_url
         FROM purchases p
         LEFT JOIN LATERAL (
           SELECT payment_id, status, checkout_url
             FROM payments
            WHERE purchase_id = p.id
            ORDER BY won DESC, created_at DESC, payment_id DESC
            LIMIT 1
         ) pay ON true
        WHERE p.id = $1 AND p.user_id = $2`,
      [purchaseId, userId],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      purchaseId: r.id,
      status: r.status,
      sectorId: r.sector_id,
      quantity: r.quantity,
      amountCents: r.amount_cents,
      expiresAt: r.expires_at,
      payment: r.payment_id
        ? { paymentId: r.payment_id, status: r.payment_status, checkoutUrl: r.checkout_url }
        : null,
    };
  }
}
