import { positiveInt } from 'src/purchase/application/shared/PurchaseJobsConfig';

/** Intervalos del scheduler de jobs. Clase abstracta: token de inyección de Nest. */
export abstract class PurchaseSchedulerConfig {
  abstract readonly expirerIntervalMs: number;
  abstract readonly reconcilerIntervalMs: number;
  abstract readonly outboxIntervalMs: number;
}

export function purchaseSchedulerConfigFromEnv(env: NodeJS.ProcessEnv = process.env): PurchaseSchedulerConfig {
  return {
    expirerIntervalMs: positiveInt(env.EXPIRER_INTERVAL_MS, 15_000),
    reconcilerIntervalMs: positiveInt(env.RECONCILER_INTERVAL_MS, 60_000),
    outboxIntervalMs: positiveInt(env.OUTBOX_INTERVAL_MS, 5_000),
  };
}
