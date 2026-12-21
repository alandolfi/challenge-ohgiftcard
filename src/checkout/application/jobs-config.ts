/** Parámetros de los jobs del checkout (plan §5 y §6). Todos configurables por entorno. */
export interface CheckoutJobsConfig {
  /** Máximo de compras por estado que procesa una corrida del expirador. */
  expirerBatchSize: number;
  /**
   * Gracia sobre expires_at mientras la pasarela no responde la consulta por referencia: pasada,
   * la compra expira igual y un pago que aparezca después entra como pago tardío.
   */
  expirerGatewayGraceMinutes: number;
  /** Máximo de compras que consulta una corrida del reconciliador. */
  reconcilerBatchSize: number;
  /** Antigüedad máxima (por created_at) de las compras que mira el reconciliador. */
  reconcilerWindowHours: number;
  /** Máximo de mensajes que toma una corrida del worker de outbox. */
  outboxBatchSize: number;
  /**
   * Lease de un mensaje tomado. Debe superar el timeout de las llamadas externas: si vence, otro
   * worker puede reclamarlo (seguro: emisión y reembolso son idempotentes y el resultado tardío se
   * descarta).
   */
  outboxLeaseSeconds: number;
  /** Primer backoff; se duplica en cada intento (±20% de jitter). */
  outboxBaseBackoffSeconds: number;
  /** Tope entre intentos (S18: 5 min). */
  outboxMaxBackoffSeconds: number;
  /** Plazo de reintento de la emisión, contado desde la creación del mensaje (S14: 6 h). */
  issuanceDeadlineHours: number;
  /** Un reembolso que supera esta cantidad de intentos dispara REFUND_RETRYING (plan §10: 5). */
  refundAlertAfterAttempts: number;
}

export const CHECKOUT_JOBS_CONFIG = Symbol('CheckoutJobsConfig');

export const DEFAULT_CHECKOUT_JOBS_CONFIG: CheckoutJobsConfig = {
  expirerBatchSize: 100,
  expirerGatewayGraceMinutes: 5,
  reconcilerBatchSize: 100,
  reconcilerWindowHours: 24,
  outboxBatchSize: 50,
  outboxLeaseSeconds: 120,
  outboxBaseBackoffSeconds: 5,
  outboxMaxBackoffSeconds: 300,
  issuanceDeadlineHours: 6,
  refundAlertAfterAttempts: 5,
};

export function checkoutJobsConfigFromEnv(env: NodeJS.ProcessEnv = process.env): CheckoutJobsConfig {
  const d = DEFAULT_CHECKOUT_JOBS_CONFIG;
  return {
    expirerBatchSize: positiveInt(env.EXPIRER_BATCH_SIZE, d.expirerBatchSize),
    expirerGatewayGraceMinutes: positiveInt(env.EXPIRER_GATEWAY_GRACE_MINUTES, d.expirerGatewayGraceMinutes),
    reconcilerBatchSize: positiveInt(env.RECONCILER_BATCH_SIZE, d.reconcilerBatchSize),
    reconcilerWindowHours: positiveInt(env.RECONCILER_WINDOW_HOURS, d.reconcilerWindowHours),
    outboxBatchSize: positiveInt(env.OUTBOX_BATCH_SIZE, d.outboxBatchSize),
    outboxLeaseSeconds: positiveInt(env.OUTBOX_LEASE_SECONDS, d.outboxLeaseSeconds),
    outboxBaseBackoffSeconds: positiveInt(env.OUTBOX_BASE_BACKOFF_SECONDS, d.outboxBaseBackoffSeconds),
    outboxMaxBackoffSeconds: positiveInt(env.OUTBOX_MAX_BACKOFF_SECONDS, d.outboxMaxBackoffSeconds),
    issuanceDeadlineHours: positiveInt(env.ISSUANCE_DEADLINE_HOURS, d.issuanceDeadlineHours),
    refundAlertAfterAttempts: positiveInt(env.REFUND_ALERT_AFTER_ATTEMPTS, d.refundAlertAfterAttempts),
  };
}

export function positiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`Invalid positive integer: "${raw}"`);
  return n;
}
