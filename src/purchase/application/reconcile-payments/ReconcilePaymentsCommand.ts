/**
 * Job del reconciliador (plan §6, "Webhook nunca llega"). Command invocable: en tests se dispara a
 * mano; en producción lo dispara el scheduler de infrastructure/jobs.
 */
export class ReconcilePaymentsCommand {
  /** `batchSize` pisa el tamaño de lote configurado. */
  constructor(readonly batchSize?: number) {}
}

export interface ReconcilePaymentsResult {
  /** Compras consultadas a la pasarela en esta corrida. */
  checked: number;
  /** Compras con algún pago aprobado que el reconciliador resolvió (PAID o reembolso decidido). */
  applied: string[];
  /** Compras cuya consulta a la pasarela falló: se reintentan en una corrida posterior. */
  failed: string[];
}
