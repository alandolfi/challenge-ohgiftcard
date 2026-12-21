/**
 * Job del expirador (plan §5). Es un command invocable: en tests se dispara a mano con el reloj
 * falso; en producción lo dispara el scheduler de infrastructure/jobs.
 */
export class ExpireReservationsCommand {
  /** `batchSize` pisa el tamaño de lote configurado (cuántas compras por estado y por corrida). */
  constructor(readonly batchSize?: number) {}
}

export interface ExpireReservationsResult {
  /** Compras que pasaron a EXPIRED en esta corrida (con su stock devuelto). */
  expired: string[];
  /** Compras que el expirador encontró pagadas en la pasarela y pasó a PAID. */
  paid: string[];
  /** Compras vencidas que no se tocaron porque la pasarela no respondió y sigue la gracia. */
  deferred: string[];
}
