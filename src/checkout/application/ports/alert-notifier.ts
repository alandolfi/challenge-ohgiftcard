export type AlertSeverity = 'warning' | 'critical';

/** Catálogo de alertas (plan §10). */
export type AlertCode =
  | 'REFUND_RETRYING'
  | 'ISSUANCE_NEEDS_REVIEW'
  | 'ISSUANCE_REFUNDED'
  | 'PAYMENT_MISMATCH'
  | 'WEBHOOK_INVALID_SIGNATURE';

export interface Alert {
  severity: AlertSeverity;
  code: AlertCode;
  purchaseId?: string;
  paymentId?: string;
  detail: string;
}

/** Avisa a operaciones. Se invoca DESPUÉS de confirmar la transacción (es una llamada externa). */
export interface AlertNotifier {
  notify(alert: Alert): Promise<void>;
}

export const ALERT_NOTIFIER = Symbol('AlertNotifier');
