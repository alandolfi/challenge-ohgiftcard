import { CommandHandler, ICommandHandler } from '@nestjs/cqrs';
import { assertTransition, Purchase, PurchaseStatus } from 'src/purchase/domain/Purchase';
import { PurchaseJobsConfig } from 'src/purchase/application/shared/PurchaseJobsConfig';
import { AlertNotifier, AlertSeverity } from 'src/shared/domain/AlertNotifier';
import { PurchaseAlert, PurchaseAlertCode } from 'src/purchase/domain/PurchaseAlert';
import { Clock } from 'src/shared/domain/Clock';
import { Payment, PaymentStatus } from 'src/purchase/domain/Payment';
import { PaymentGateway } from 'src/purchase/domain/PaymentGateway';
import { ClaimedOutboxMessage, OutboxMessageType } from 'src/purchase/domain/OutboxRepository';
import {
  IssuanceFailureKind,
  IssuanceLookup,
  IssueTicketsRequest,
  TicketIssuer,
  TicketIssuerError,
} from 'src/purchase/domain/TicketIssuer';
import { TransactionalRepositories, UnitOfWork } from 'src/purchase/domain/UnitOfWork';
import { backoffDelayMs } from 'src/purchase/application/shared/Backoff';
import { ProcessOutboxCommand, ProcessOutboxResult } from './ProcessOutboxCommand';

type Recorded = 'done' | 'retried' | 'failed' | 'stale';

interface Outcome {
  recorded: Recorded;
  /** Alertas a emitir DESPUÉS del commit, solo si el resultado se registró (lease propio). */
  alerts: PurchaseAlert[];
}

/** Falla de un intento de emisión. `ambiguous` = este intento, o uno anterior, pudo haber emitido. */
interface IssuanceFailure {
  message: string;
  permanent: boolean;
  ambiguous: boolean;
}

/**
 * Worker de outbox (plan §6, S14, S18). Por corrida:
 *
 *  1. Toma mensajes vencidos con lease (`FOR UPDATE SKIP LOCKED` + `locked_until` + token), en una
 *     sentencia autocommit: no queda ninguna transacción abierta.
 *  2. Antes de cada llamada externa renueva el lease de ESE mensaje (now + lease) con su token: el
 *     lease del claim cubre todo el batch y, si el servicio está lento, vence antes de llegar a los
 *     últimos. Si el token ya no es propio, el mensaje se descarta sin llamar a nada.
 *     Ejecuta el efecto externo FUERA de toda transacción (servicio QR o pasarela).
 *  3. Registra el resultado en UNA transacción cuyo primer paso es la actualización condicional del
 *     mensaje por su token: si el lease venció y otro worker lo reclamó, no se aplica nada.
 *
 * ISSUE_TICKETS: éxito → PAID → ISSUED. 5xx/408/429/timeout → reintento con backoff hasta el plazo
 * (6 h desde la creación del mensaje); al agotarlo se consulta al servicio QR por la clave de
 * idempotencia: emitida → ISSUED; no emitida confirmada → reembolso + stock liberado; no se puede
 * confirmar → FAILED + revisión manual (nunca se reembolsa una emisión ambigua). 4xx permanente →
 * FAILED + revisión manual, la compra queda PAID.
 *
 * REFUND_PAYMENT: reembolso en la pasarela (idempotente) → pago REFUNDED y, si era el ganador de una
 * compra REFUND_PENDING, compra REFUNDED. Falla → reintenta para siempre; alerta al superar el umbral.
 */
@CommandHandler(ProcessOutboxCommand)
export class ProcessOutboxHandler implements ICommandHandler<ProcessOutboxCommand, ProcessOutboxResult> {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
    private readonly issuer: TicketIssuer,
    private readonly gateway: PaymentGateway,
    private readonly alerts: AlertNotifier,
    private readonly config: PurchaseJobsConfig,
  ) {}

  async execute(cmd: ProcessOutboxCommand): Promise<ProcessOutboxResult> {
    const now = this.clock.now();
    const limit = cmd.batchSize ?? this.config.outboxBatchSize;
    const claimed = await this.uow.repos.outbox.claimDue(now, this.leaseUntil(), limit);
    const result: ProcessOutboxResult = { claimed: claimed.map((m) => m.id), done: [], retried: [], failed: [], stale: [] };

    for (const message of claimed) {
      if (!(await this.renewLease(message))) {
        result.stale.push(message.id);
        continue;
      }
      const outcome =
        message.type === OutboxMessageType.ISSUE_TICKETS ? await this.issueTickets(message) : await this.refundPayment(message);
      result[outcome.recorded].push(message.id);
      for (const alert of outcome.alerts) await this.alerts.notify(alert);
    }
    return result;
  }

  // --- ISSUE_TICKETS ---

  private async issueTickets(m: ClaimedOutboxMessage): Promise<Outcome> {
    const purchase = m.purchaseId ? await this.uow.repos.purchases.findById(m.purchaseId) : null;
    // Nada que emitir (ya emitida, o la compra salió de PAID por otra vía).
    if (!purchase) return this.skip(m, 'purchase missing');
    if (purchase.status !== PurchaseStatus.PAID) return this.skip(m, `purchase ${purchase.status}`);

    try {
      await this.issuer.issue(toIssueRequest(purchase));
    } catch (error) {
      return this.handleIssuanceFailure(m, purchase, toIssuanceFailure(m, error));
    }
    return this.markIssued(m, purchase);
  }

  private async handleIssuanceFailure(m: ClaimedOutboxMessage, purchase: Purchase, failure: IssuanceFailure): Promise<Outcome> {
    if (failure.permanent) {
      const detail = `La emisión respondió un error no transitorio (${failure.message}); la compra queda PAID`;
      return this.sendToReview(m, purchase, failure.message, failure.ambiguous, detail);
    }

    const now = this.clock.now();
    const deadline = this.issuanceDeadline(m);
    if (now >= deadline) return this.resolveDeadline(m, purchase, failure);
    return this.retryIssuance(m, failure, now, deadline);
  }

  private retryIssuance(m: ClaimedOutboxMessage, failure: IssuanceFailure, now: Date, deadline: Date): Promise<Outcome> {
    // El último reintento cae justo en el plazo: ahí se decide con la consulta por clave.
    const nextAttemptAt = new Date(Math.min(now.getTime() + this.backoff(m.attempts + 1), deadline.getTime()));
    return this.record(async (repos) => {
      const attempts = await repos.outbox.scheduleRetry(m.id, m.leaseToken, {
        nextAttemptAt,
        lastError: failure.message,
        ambiguous: failure.ambiguous,
      });
      return attempts === null ? 'stale' : 'retried';
    });
  }

  /** Plazo agotado: solo una no-emisión CONFIRMADA habilita el reembolso (plan §6, S14). */
  private async resolveDeadline(m: ClaimedOutboxMessage, purchase: Purchase, failure: IssuanceFailure): Promise<Outcome> {
    if (!(await this.renewLease(m))) return { recorded: 'stale', alerts: [] };

    switch (await this.lookupIssuance(purchase)) {
      case IssuanceLookup.ISSUED:
        return this.markIssued(m, purchase);
      case IssuanceLookup.NOT_ISSUED:
        return this.refundNotIssued(m, purchase, failure);
      default:
        return this.reviewUnknownIssuance(m, purchase, failure);
    }
  }

  private async lookupIssuance(purchase: Purchase): Promise<IssuanceLookup> {
    try {
      return await this.issuer.findByIdempotencyKey(purchase.id);
    } catch {
      return IssuanceLookup.UNKNOWN;
    }
  }

  private markIssued(m: ClaimedOutboxMessage, purchase: Purchase): Promise<Outcome> {
    return this.record(async (repos) => {
      if (!(await repos.outbox.markDone(m.id, m.leaseToken))) return 'stale';
      assertTransition(PurchaseStatus.PAID, PurchaseStatus.ISSUED);
      await repos.purchases.transition(purchase.id, PurchaseStatus.PAID, PurchaseStatus.ISSUED);
      return 'done';
    });
  }

  private async refundNotIssued(m: ClaimedOutboxMessage, purchase: Purchase, failure: IssuanceFailure): Promise<Outcome> {
    const now = this.clock.now();
    let refundedPaymentId: string | undefined;
    const outcome = await this.record(async (repos) => {
      const note = `deadline: not issued, refunding (${failure.message})`;
      if (!(await repos.outbox.markDone(m.id, m.leaseToken, note))) return 'stale';
      refundedPaymentId = await refundUnissued(repos, purchase.id, now);
      return 'done';
    });

    if (outcome.recorded === 'done' && refundedPaymentId) {
      outcome.alerts.push({
        severity: AlertSeverity.WARNING,
        code: PurchaseAlertCode.ISSUANCE_REFUNDED,
        purchaseId: purchase.id,
        paymentId: refundedPaymentId,
        detail: `Emisión no confirmada tras ${this.config.issuanceDeadlineHours} h; no emitida según el servicio QR: se reembolsa y se libera el stock`,
      });
    }
    return outcome;
  }

  /**
   * No se puede confirmar: si emitió y respondió con timeout, reembolsar y liberar stock dejaría
   * entradas emitidas + dinero devuelto + stock otra vez a la venta. Revisión manual.
   */
  private reviewUnknownIssuance(m: ClaimedOutboxMessage, purchase: Purchase, failure: IssuanceFailure): Promise<Outcome> {
    const attempts = failure.ambiguous ? ' (hubo intentos ambiguos)' : '';
    const detail = `Emisión sin confirmar tras ${this.config.issuanceDeadlineHours} h${attempts}; no se reembolsa ni se libera stock`;
    return this.sendToReview(m, purchase, `deadline: issuance unknown (${failure.message})`, failure.ambiguous, detail);
  }

  /** El mensaje queda FAILED y una persona lo resuelve; la compra no cambia. */
  private sendToReview(
    m: ClaimedOutboxMessage,
    purchase: Purchase,
    lastError: string,
    ambiguous: boolean,
    detail: string,
  ): Promise<Outcome> {
    return this.record(
      async (repos) => ((await repos.outbox.markFailed(m.id, m.leaseToken, lastError, ambiguous)) ? 'failed' : 'stale'),
      [needsReview(purchase, m, detail)],
    );
  }

  // --- REFUND_PAYMENT ---

  private async refundPayment(m: ClaimedOutboxMessage): Promise<Outcome> {
    const payment = m.paymentId ? await this.uow.repos.payments.findById(m.paymentId) : null;
    if (!payment) return this.skip(m, 'payment missing');
    if (payment.status !== PaymentStatus.REFUND_PENDING) return this.skip(m, `payment ${payment.status}`);

    try {
      await this.gateway.refund(payment.paymentId); // idempotente en la pasarela (plan §13)
    } catch (error) {
      return this.retryRefund(m, payment, errorMessage(error));
    }
    return this.markRefunded(m, payment);
  }

  /** Un reembolso se reintenta para siempre; al superar el umbral se avisa. */
  private async retryRefund(m: ClaimedOutboxMessage, payment: Payment, lastError: string): Promise<Outcome> {
    const nextAttemptAt = new Date(this.clock.now().getTime() + this.backoff(m.attempts + 1));
    let attempts: number | null = null;
    const outcome = await this.record(async (repos) => {
      attempts = await repos.outbox.scheduleRetry(m.id, m.leaseToken, { nextAttemptAt, lastError, ambiguous: false });
      return attempts === null ? 'stale' : 'retried';
    });

    // Una sola alerta por cruce del umbral: los intentos solo crecen, así que pasa una vez.
    if (attempts === this.config.refundAlertAfterAttempts + 1) {
      outcome.alerts.push({
        severity: AlertSeverity.CRITICAL,
        code: PurchaseAlertCode.REFUND_RETRYING,
        purchaseId: payment.purchaseId ?? undefined,
        paymentId: payment.paymentId,
        detail: `El reembolso falló ${attempts} veces (${lastError}); se sigue reintentando`,
      });
    }
    return outcome;
  }

  private markRefunded(m: ClaimedOutboxMessage, payment: Payment): Promise<Outcome> {
    return this.record(async (repos) => {
      if (!(await repos.outbox.markDone(m.id, m.leaseToken))) return 'stale';
      // payments es la fuente de verdad del dinero; la compra acompaña en la misma transacción.
      await repos.payments.transition(payment.paymentId, [PaymentStatus.REFUND_PENDING], PaymentStatus.REFUNDED);
      if (payment.won && payment.purchaseId) {
        await repos.purchases.transition(payment.purchaseId, PurchaseStatus.REFUND_PENDING, PurchaseStatus.REFUNDED);
      }
      return 'done';
    });
  }

  // --- helpers ---

  private async record(work: (repos: TransactionalRepositories) => Promise<Recorded>, alerts: PurchaseAlert[] = []): Promise<Outcome> {
    const recorded = await this.uow.run(work);
    // Un resultado descartado (lease ajeno) no alerta: lo hace quien sí lo registró.
    return { recorded, alerts: recorded === 'stale' ? [] : alerts };
  }

  /** Ya no hay nada que hacer con este mensaje: se cierra sin llamar a ningún servicio. */
  private skip(m: ClaimedOutboxMessage, reason: string): Promise<Outcome> {
    return this.record(async (repos) =>
      (await repos.outbox.markDone(m.id, m.leaseToken, `skipped: ${reason}`)) ? 'done' : 'stale',
    );
  }

  private issuanceDeadline(m: ClaimedOutboxMessage): Date {
    return new Date(m.createdAt.getTime() + this.config.issuanceDeadlineHours * 3_600_000);
  }

  private leaseUntil(): Date {
    return new Date(this.clock.now().getTime() + this.config.outboxLeaseSeconds * 1_000);
  }

  /** Lease fresco para la próxima llamada externa; false = el mensaje ya no es de este worker. */
  private renewLease(m: ClaimedOutboxMessage): Promise<boolean> {
    return this.uow.repos.outbox.renewLease(m.id, m.leaseToken, this.leaseUntil());
  }

  private backoff(attempt: number): number {
    return backoffDelayMs(attempt, this.config.outboxBaseBackoffSeconds * 1_000, this.config.outboxMaxBackoffSeconds * 1_000);
  }
}

/**
 * No-emisión confirmada (plan §5): PAID → REFUND_PENDING, stock devuelto y el pago ganador
 * APPROVED → REFUND_PENDING con su reembolso encolado, todo en la transacción recibida.
 * Devuelve el pago a reembolsar, o undefined si la compra ya no estaba PAID.
 */
async function refundUnissued(repos: TransactionalRepositories, purchaseId: string, now: Date): Promise<string | undefined> {
  // Bloquea la fila: serializa con un pago extra que se esté aplicando a la misma compra.
  const purchase = await repos.purchases.findByIdForUpdate(purchaseId);
  if (!purchase || purchase.status !== PurchaseStatus.PAID) return undefined;
  assertTransition(PurchaseStatus.PAID, PurchaseStatus.REFUND_PENDING);
  if (!(await repos.purchases.transition(purchase.id, PurchaseStatus.PAID, PurchaseStatus.REFUND_PENDING))) {
    throw new Error(`Purchase ${purchase.id} changed while locked`);
  }
  await repos.sectors.release(purchase.sectorId, purchase.quantity);
  const winner = (await repos.payments.findByPurchase(purchase.id)).find((p) => p.status === PaymentStatus.APPROVED);
  if (!winner) throw new Error(`PAID purchase ${purchase.id} has no APPROVED payment`);
  await repos.payments.transition(winner.paymentId, [PaymentStatus.APPROVED], PaymentStatus.REFUND_PENDING);
  await repos.outbox.enqueue({
    type: OutboxMessageType.REFUND_PAYMENT,
    purchaseId: purchase.id,
    paymentId: winner.paymentId,
    dedupeKey: `refund:${winner.paymentId}`,
    now,
  });
  return winner.paymentId;
}

function toIssueRequest(purchase: Purchase): IssueTicketsRequest {
  return {
    idempotencyKey: purchase.id,
    purchaseId: purchase.id,
    userId: purchase.userId,
    eventId: purchase.eventId,
    sectorId: purchase.sectorId,
    quantity: purchase.quantity,
  };
}

/** Un error que el servicio no clasificó se trata como ambiguo: pudo haber emitido. */
function toIssuanceFailure(m: ClaimedOutboxMessage, error: unknown): IssuanceFailure {
  const kind = error instanceof TicketIssuerError ? error.kind : IssuanceFailureKind.AMBIGUOUS;
  return {
    message: errorMessage(error),
    permanent: kind === IssuanceFailureKind.PERMANENT,
    ambiguous: m.hadAmbiguousAttempt || kind === IssuanceFailureKind.AMBIGUOUS,
  };
}

function needsReview(purchase: Purchase, m: ClaimedOutboxMessage, detail: string): PurchaseAlert {
  return {
    severity: AlertSeverity.CRITICAL,
    code: PurchaseAlertCode.ISSUANCE_NEEDS_REVIEW,
    purchaseId: purchase.id,
    paymentId: m.paymentId ?? undefined,
    detail,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
