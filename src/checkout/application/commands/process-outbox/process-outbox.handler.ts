import { Inject } from '@nestjs/common';
import { CommandHandler, ICommandHandler } from '@nestjs/cqrs';
import { assertTransition, Purchase } from '../../../domain/purchase';
import { CHECKOUT_JOBS_CONFIG, CheckoutJobsConfig } from '../../jobs-config';
import { Alert, ALERT_NOTIFIER, AlertNotifier } from '../../ports/alert-notifier';
import { CLOCK, Clock } from '../../ports/clock';
import { PAYMENT_GATEWAY, PaymentGateway } from '../../ports/payment-gateway';
import { ClaimedOutboxMessage } from '../../ports/repositories';
import { IssuanceLookup, TICKET_ISSUER, TicketIssuer, TicketIssuerError } from '../../ports/ticket-issuer';
import { TransactionalRepositories, UNIT_OF_WORK, UnitOfWork } from '../../ports/unit-of-work';
import { backoffDelayMs } from '../../services/backoff';
import { ProcessOutboxCommand, ProcessOutboxResult } from './process-outbox.command';

type Recorded = 'done' | 'retried' | 'failed' | 'stale';

interface Outcome {
  recorded: Recorded;
  /** Alertas a emitir DESPUÉS del commit, solo si el resultado se registró (lease propio). */
  alerts: Alert[];
}

/**
 * Worker de outbox (plan §6, S14, S18). Por corrida:
 *
 *  1. Toma mensajes vencidos con lease (`FOR UPDATE SKIP LOCKED` + `locked_until` + token), en una
 *     sentencia autocommit: no queda ninguna transacción abierta.
 *  2. Ejecuta el efecto externo FUERA de toda transacción (servicio QR o pasarela).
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
    @Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(TICKET_ISSUER) private readonly issuer: TicketIssuer,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
    @Inject(ALERT_NOTIFIER) private readonly alerts: AlertNotifier,
    @Inject(CHECKOUT_JOBS_CONFIG) private readonly config: CheckoutJobsConfig,
  ) {}

  async execute(cmd: ProcessOutboxCommand): Promise<ProcessOutboxResult> {
    const now = this.clock.now();
    const leaseUntil = new Date(now.getTime() + this.config.outboxLeaseSeconds * 1_000);
    const limit = cmd.batchSize ?? this.config.outboxBatchSize;
    const claimed = await this.uow.repos.outbox.claimDue(now, leaseUntil, limit);
    const result: ProcessOutboxResult = { claimed: claimed.map((m) => m.id), done: [], retried: [], failed: [], stale: [] };

    for (const message of claimed) {
      const outcome =
        message.type === 'ISSUE_TICKETS' ? await this.issueTickets(message) : await this.refundPayment(message);
      result[outcome.recorded].push(message.id);
      for (const alert of outcome.alerts) await this.alerts.notify(alert);
    }
    return result;
  }

  // --- ISSUE_TICKETS ---

  private async issueTickets(m: ClaimedOutboxMessage): Promise<Outcome> {
    const purchase = m.purchaseId ? await this.uow.repos.purchases.findById(m.purchaseId) : null;
    if (!purchase || purchase.status !== 'PAID') {
      // Nada que emitir (ya emitida, o la compra salió de PAID por otra vía).
      const note = `skipped: purchase ${purchase ? purchase.status : 'missing'}`;
      return this.record(async (repos) => (await repos.outbox.markDone(m.id, m.leaseToken, note)) ? 'done' : 'stale');
    }

    try {
      await this.issuer.issue({
        idempotencyKey: purchase.id,
        purchaseId: purchase.id,
        userId: purchase.userId,
        eventId: purchase.eventId,
        sectorId: purchase.sectorId,
        quantity: purchase.quantity,
      });
      return this.record((repos) => this.markIssued(repos, m, purchase));
    } catch (error) {
      const kind = error instanceof TicketIssuerError ? error.kind : 'AMBIGUOUS';
      const message = errorMessage(error);
      const ambiguous = m.hadAmbiguousAttempt || kind === 'AMBIGUOUS';

      if (kind === 'PERMANENT') {
        return this.record(
          async (repos) => ((await repos.outbox.markFailed(m.id, m.leaseToken, message, ambiguous)) ? 'failed' : 'stale'),
          [needsReview(purchase, m, `La emisión respondió un error no transitorio (${message}); la compra queda PAID`)],
        );
      }

      const now = this.clock.now();
      const deadline = m.createdAt.getTime() + this.config.issuanceDeadlineHours * 3_600_000;
      if (now.getTime() >= deadline) return this.resolveDeadline(m, purchase, message, ambiguous);

      const delay = this.backoff(m.attempts + 1);
      // El último reintento cae justo en el plazo: ahí se decide con la consulta por clave.
      const nextAttemptAt = new Date(Math.min(now.getTime() + delay, deadline));
      return this.record(async (repos) =>
        (await repos.outbox.scheduleRetry(m.id, m.leaseToken, { nextAttemptAt, lastError: message, ambiguous })) === null
          ? 'stale'
          : 'retried',
      );
    }
  }

  /** Plazo agotado: solo una no-emisión CONFIRMADA habilita el reembolso (plan §6, S14). */
  private async resolveDeadline(m: ClaimedOutboxMessage, purchase: Purchase, lastError: string, ambiguous: boolean): Promise<Outcome> {
    let lookup: IssuanceLookup;
    try {
      lookup = await this.issuer.findByIdempotencyKey(purchase.id);
    } catch {
      lookup = 'UNKNOWN';
    }

    if (lookup === 'ISSUED') return this.record((repos) => this.markIssued(repos, m, purchase));

    if (lookup === 'NOT_ISSUED') {
      const now = this.clock.now();
      let refundedPaymentId: string | undefined;
      const outcome = await this.record(async (repos) => {
        if (!(await repos.outbox.markDone(m.id, m.leaseToken, `deadline: not issued, refunding (${lastError})`))) return 'stale';
        refundedPaymentId = await refundUnissued(repos, purchase.id, now);
        return 'done';
      });
      if (outcome.recorded === 'done' && refundedPaymentId) {
        outcome.alerts.push({
          severity: 'warning',
          code: 'ISSUANCE_REFUNDED',
          purchaseId: purchase.id,
          paymentId: refundedPaymentId,
          detail: `Emisión no confirmada tras ${this.config.issuanceDeadlineHours} h; no emitida según el servicio QR: se reembolsa y se libera el stock`,
        });
      }
      return outcome;
    }

    // No se puede confirmar: si emitió y respondió con timeout, reembolsar y liberar stock dejaría
    // entradas emitidas + dinero devuelto + stock otra vez a la venta. Revisión manual.
    return this.record(
      async (repos) => ((await repos.outbox.markFailed(m.id, m.leaseToken, `deadline: issuance unknown (${lastError})`, ambiguous)) ? 'failed' : 'stale'),
      [
        needsReview(
          purchase,
          m,
          `Emisión sin confirmar tras ${this.config.issuanceDeadlineHours} h` +
            `${ambiguous ? ' (hubo intentos ambiguos)' : ''}; no se reembolsa ni se libera stock`,
        ),
      ],
    );
  }

  private async markIssued(repos: TransactionalRepositories, m: ClaimedOutboxMessage, purchase: Purchase): Promise<Recorded> {
    if (!(await repos.outbox.markDone(m.id, m.leaseToken))) return 'stale';
    assertTransition('PAID', 'ISSUED');
    await repos.purchases.transition(purchase.id, 'PAID', 'ISSUED');
    return 'done';
  }

  // --- REFUND_PAYMENT ---

  private async refundPayment(m: ClaimedOutboxMessage): Promise<Outcome> {
    const payment = m.paymentId ? await this.uow.repos.payments.findById(m.paymentId) : null;
    if (!payment || payment.status !== 'REFUND_PENDING') {
      const note = `skipped: payment ${payment ? payment.status : 'missing'}`;
      return this.record(async (repos) => ((await repos.outbox.markDone(m.id, m.leaseToken, note)) ? 'done' : 'stale'));
    }

    try {
      await this.gateway.refund(payment.paymentId); // idempotente en la pasarela (plan §13)
    } catch (error) {
      const message = errorMessage(error);
      const nextAttemptAt = new Date(this.clock.now().getTime() + this.backoff(m.attempts + 1));
      let attempts: number | null = null;
      const outcome = await this.record(async (repos) => {
        attempts = await repos.outbox.scheduleRetry(m.id, m.leaseToken, { nextAttemptAt, lastError: message, ambiguous: false });
        return attempts === null ? 'stale' : 'retried';
      });
      // Una sola alerta por cruce del umbral: los intentos solo crecen, así que pasa una vez.
      if (attempts === this.config.refundAlertAfterAttempts + 1) {
        outcome.alerts.push({
          severity: 'critical',
          code: 'REFUND_RETRYING',
          purchaseId: payment.purchaseId ?? undefined,
          paymentId: payment.paymentId,
          detail: `El reembolso falló ${attempts} veces (${message}); se sigue reintentando`,
        });
      }
      return outcome;
    }

    return this.record(async (repos) => {
      if (!(await repos.outbox.markDone(m.id, m.leaseToken))) return 'stale';
      // payments es la fuente de verdad del dinero; la compra acompaña en la misma transacción.
      await repos.payments.transition(payment.paymentId, ['REFUND_PENDING'], 'REFUNDED');
      if (payment.won && payment.purchaseId) {
        await repos.purchases.transition(payment.purchaseId, 'REFUND_PENDING', 'REFUNDED');
      }
      return 'done';
    });
  }

  // --- helpers ---

  private async record(work: (repos: TransactionalRepositories) => Promise<Recorded>, alerts: Alert[] = []): Promise<Outcome> {
    const recorded = await this.uow.run(work);
    // Un resultado descartado (lease ajeno) no alerta: lo hace quien sí lo registró.
    return { recorded, alerts: recorded === 'stale' ? [] : alerts };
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
  if (!purchase || purchase.status !== 'PAID') return undefined;
  assertTransition('PAID', 'REFUND_PENDING');
  if (!(await repos.purchases.transition(purchase.id, 'PAID', 'REFUND_PENDING'))) {
    throw new Error(`Purchase ${purchase.id} changed while locked`);
  }
  await repos.sectors.release(purchase.sectorId, purchase.quantity);
  const winner = (await repos.payments.findByPurchase(purchase.id)).find((p) => p.status === 'APPROVED');
  if (!winner) throw new Error(`PAID purchase ${purchase.id} has no APPROVED payment`);
  await repos.payments.transition(winner.paymentId, ['APPROVED'], 'REFUND_PENDING');
  await repos.outbox.enqueue({
    type: 'REFUND_PAYMENT',
    purchaseId: purchase.id,
    paymentId: winner.paymentId,
    dedupeKey: `refund:${winner.paymentId}`,
    now,
  });
  return winner.paymentId;
}

function needsReview(purchase: Purchase, m: ClaimedOutboxMessage, detail: string): Alert {
  return {
    severity: 'critical',
    code: 'ISSUANCE_NEEDS_REVIEW',
    purchaseId: purchase.id,
    paymentId: m.paymentId ?? undefined,
    detail,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
