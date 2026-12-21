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
}

export const CHECKOUT_JOBS_CONFIG = Symbol('CheckoutJobsConfig');

export const DEFAULT_CHECKOUT_JOBS_CONFIG: CheckoutJobsConfig = {
  expirerBatchSize: 100,
  expirerGatewayGraceMinutes: 5,
  reconcilerBatchSize: 100,
  reconcilerWindowHours: 24,
};

export function checkoutJobsConfigFromEnv(env: NodeJS.ProcessEnv = process.env): CheckoutJobsConfig {
  const d = DEFAULT_CHECKOUT_JOBS_CONFIG;
  return {
    expirerBatchSize: positiveInt(env.EXPIRER_BATCH_SIZE, d.expirerBatchSize),
    expirerGatewayGraceMinutes: positiveInt(env.EXPIRER_GATEWAY_GRACE_MINUTES, d.expirerGatewayGraceMinutes),
    reconcilerBatchSize: positiveInt(env.RECONCILER_BATCH_SIZE, d.reconcilerBatchSize),
    reconcilerWindowHours: positiveInt(env.RECONCILER_WINDOW_HOURS, d.reconcilerWindowHours),
  };
}

export function positiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`Invalid positive integer: "${raw}"`);
  return n;
}
