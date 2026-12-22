/**
 * Servicio de emisión de entradas (QR) de otro equipo (S6): API REST propia que a veces responde
 * lento o con errores. Se lo llama SOLO desde el worker de outbox, nunca dentro de una transacción.
 *
 * Supuesto (plan §13, §15.1): el servicio es idempotente por `idempotencyKey` y permite consultar
 * por esa clave si una emisión ocurrió.
 */
export interface IssueTicketsRequest {
  /** Siempre el id de la compra: reintentos y workers concurrentes nunca emiten dos veces. */
  idempotencyKey: string;
  purchaseId: string;
  userId: string;
  eventId: string;
  sectorId: string;
  quantity: number;
}

/**
 * Clasificación de una falla de emisión:
 *  - TRANSIENT: 5xx, 408, 429 → se reintenta; el servicio respondió, así que no emitió.
 *  - AMBIGUOUS: timeout / conexión cortada → se reintenta, pero pudo haber emitido.
 *  - PERMANENT: otro 4xx → no se reintenta (puede ser un bug nuestro): revisión manual.
 */
export enum IssuanceFailureKind {
  TRANSIENT = 'TRANSIENT',
  AMBIGUOUS = 'AMBIGUOUS',
  PERMANENT = 'PERMANENT',
}

export class TicketIssuerError extends Error {
  constructor(
    readonly kind: IssuanceFailureKind,
    message: string,
    readonly httpStatus?: number,
  ) {
    super(message);
  }
}

/** 408, 429 y 5xx son transitorios; cualquier otro 4xx es permanente. */
export function classifyIssuerHttpStatus(status: number): IssuanceFailureKind {
  if (status === 408 || status === 429 || status >= 500) return IssuanceFailureKind.TRANSIENT;
  return IssuanceFailureKind.PERMANENT;
}

/** Resultado de consultar por clave de idempotencia. UNKNOWN = el servicio no puede confirmarlo. */
export enum IssuanceLookup {
  ISSUED = 'ISSUED',
  NOT_ISSUED = 'NOT_ISSUED',
  UNKNOWN = 'UNKNOWN',
}

export abstract class TicketIssuer {
  /** Resuelve si emitió; si no, lanza TicketIssuerError (cualquier otro error se trata como ambiguo). */
  abstract issue(request: IssueTicketsRequest): Promise<void>;
  abstract findByIdempotencyKey(idempotencyKey: string): Promise<IssuanceLookup>;
}
