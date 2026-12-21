/**
 * Job del worker de outbox (plan §6): ejecuta ISSUE_TICKETS y REFUND_PAYMENT. Command invocable: en
 * tests se dispara a mano; en producción lo dispara el scheduler de infrastructure/jobs.
 */
export class ProcessOutboxCommand {
  /** `batchSize` pisa el tamaño de lote configurado. */
  constructor(readonly batchSize?: number) {}
}

/** Ids de mensajes de outbox, por resultado de esta corrida. */
export interface ProcessOutboxResult {
  claimed: string[];
  done: string[];
  retried: string[];
  failed: string[];
  /** El lease venció y otro worker reclamó el mensaje: este resultado se descartó. */
  stale: string[];
}
