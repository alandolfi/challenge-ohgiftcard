import { Alert, AlertSeverity } from 'src/shared/domain/AlertNotifier';

/** Catálogo de alertas del flujo de compra (plan §10). */
export type PurchaseAlertCode =
  | 'REFUND_RETRYING'
  | 'ISSUANCE_NEEDS_REVIEW'
  | 'ISSUANCE_REFUNDED'
  | 'PAYMENT_MISMATCH'
  | 'WEBHOOK_INVALID_SIGNATURE';

export interface PurchaseAlert extends Alert {
  severity: AlertSeverity;
  code: PurchaseAlertCode;
  purchaseId?: string;
  paymentId?: string;
  detail: string;
}
