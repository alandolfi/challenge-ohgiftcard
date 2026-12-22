export enum AlertSeverity {
  WARNING = 'warning',
  CRITICAL = 'critical',
}

/**
 * Alerta para operaciones. Genérica: cada bounded context define su catálogo de códigos y campos
 * extra (p. ej. `PurchaseAlert` en el bounded context de compra).
 */
export interface Alert {
  severity: AlertSeverity;
  code: string;
  detail: string;
}

/** Avisa a operaciones. Se invoca DESPUÉS de confirmar la transacción (es una llamada externa). */
export abstract class AlertNotifier {
  abstract notify(alert: Alert): Promise<void>;
}
