import { Alert, AlertSeverity } from 'src/shared/domain/AlertNotifier';

/** Catálogo de alertas del flujo de compra (plan §10). */
export enum PurchaseAlertCode {
  REFUND_RETRYING = 'REFUND_RETRYING',
  ISSUANCE_NEEDS_REVIEW = 'ISSUANCE_NEEDS_REVIEW',
  ISSUANCE_REFUNDED = 'ISSUANCE_REFUNDED',
  PAYMENT_MISMATCH = 'PAYMENT_MISMATCH',
  WEBHOOK_INVALID_SIGNATURE = 'WEBHOOK_INVALID_SIGNATURE',
}

export interface PurchaseAlert extends Alert {
  severity: AlertSeverity;
  code: PurchaseAlertCode;
  purchaseId?: string;
  paymentId?: string;
  detail: string;
}
