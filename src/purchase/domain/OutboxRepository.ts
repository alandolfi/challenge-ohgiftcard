export enum OutboxMessageType {
  ISSUE_TICKETS = 'ISSUE_TICKETS',
  REFUND_PAYMENT = 'REFUND_PAYMENT',
}

export enum OutboxStatus {
  PENDING = 'PENDING',
  DONE = 'DONE',
  FAILED = 'FAILED',
}

export interface NewOutboxMessage {
  type: OutboxMessageType;
  /** null solo para el reembolso de un pago huérfano. */
  purchaseId: string | null;
  paymentId: string;
  dedupeKey: string;
  /** Momento de creación (reloj de la aplicación): disponible desde ya y origen del plazo de emisión. */
  now: Date;
}

/** Mensaje tomado por un worker: `leaseToken` lo identifica como dueño del lease. */
export interface ClaimedOutboxMessage {
  id: string;
  type: OutboxMessageType;
  purchaseId: string | null;
  paymentId: string | null;
  attempts: number;
  hadAmbiguousAttempt: boolean;
  createdAt: Date;
  leaseToken: string;
}

export interface OutboxRetry {
  nextAttemptAt: Date;
  lastError: string;
  /** El intento terminó sin saber si el efecto ocurrió (timeout). Se acumula: nunca vuelve a false. */
  ambiguous: boolean;
}

/**
 * Todos los registros de resultado son CONDICIONALES al lease (`id`, `leaseToken`, PENDING) y suman
 * el intento. false/null = el lease ya no es de este worker (venció y otro reclamó el mensaje):
 * el resultado tardío se descarta y no se aplica ningún otro cambio.
 */
export abstract class OutboxRepository {
  /** INSERT ... ON CONFLICT (dedupe_key) DO NOTHING: encolar dos veces el mismo efecto no lo duplica. */
  abstract enqueue(message: NewOutboxMessage): Promise<boolean>;
  /**
   * Toma hasta `limit` mensajes PENDING vencidos (next_attempt_at <= now) sin lease vigente, con
   * FOR UPDATE SKIP LOCKED, y les pone lease hasta `leaseUntil` con un token nuevo. Una sola
   * sentencia: dos workers nunca toman el mismo mensaje mientras el lease siga vigente.
   */
  abstract claimDue(now: Date, leaseUntil: Date, limit: number): Promise<ClaimedOutboxMessage[]>;
  /**
   * Extiende el lease hasta `leaseUntil` si el token sigue siendo el vigente. Se llama justo antes de
   * cada llamada externa: el lease del claim cubre todo el batch y, con un servicio lento, puede vencer
   * antes de llegar a un mensaje. false = otro worker ya lo reclamó (o terminó): no llamar a nada.
   */
  abstract renewLease(id: string, leaseToken: string, leaseUntil: Date): Promise<boolean>;
  abstract markDone(id: string, leaseToken: string, note?: string): Promise<boolean>;
  abstract markFailed(id: string, leaseToken: string, lastError: string, ambiguous: boolean): Promise<boolean>;
  /** Devuelve los intentos acumulados tras registrar este, o null si el lease ya no era propio. */
  abstract scheduleRetry(id: string, leaseToken: string, retry: OutboxRetry): Promise<number | null>;
}
