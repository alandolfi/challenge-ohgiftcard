import { Inject } from '@nestjs/common';
import { CommandHandler, ICommandHandler } from '@nestjs/cqrs';
import { assertTransition, Purchase } from '../../../domain/purchase';
import { CHECKOUT_JOBS_CONFIG, CheckoutJobsConfig } from '../../jobs-config';
import { Alert, ALERT_NOTIFIER, AlertNotifier } from '../../ports/alert-notifier';
import { CLOCK, Clock } from '../../ports/clock';
import { GatewayPayment, PAYMENT_GATEWAY, PaymentGateway } from '../../ports/payment-gateway';
import { TransactionalRepositories, UNIT_OF_WORK, UnitOfWork } from '../../ports/unit-of-work';
import { applyFoundPayments, finalPayments } from '../../services/apply-found-payments';
import { ExpireReservationsCommand, ExpireReservationsResult } from './expire-reservations.command';

/**
 * Expirador (plan §5). Por corrida procesa, en lotes acotados y de a una compra por transacción:
 *
 *  - RESERVED vencida → EXPIRED + devolución de stock en la misma transacción. La transición es
 *    condicional: si un pago aprobado la movió antes, el expirador pierde y no toca el stock.
 *  - PAYMENT_PENDING vencida → PRIMERO consulta la pasarela por referencia (fuera de toda
 *    transacción). Con la respuesta, en UNA transacción: aplica los pagos con resultado final con
 *    la lógica única (aprobado → PAID, el stock queda) y, si la compra sigue PAYMENT_PENDING,
 *    EXPIRED + devolución de stock. Si la pasarela no responde, la deja para la próxima corrida
 *    hasta expires_at + gracia; pasada la gracia expira igual (el stock nunca queda retenido por
 *    una caída de la pasarela; un pago posterior entra como pago tardío).
 */
@CommandHandler(ExpireReservationsCommand)
export class ExpireReservationsHandler implements ICommandHandler<ExpireReservationsCommand, ExpireReservationsResult> {
  constructor(
    @Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
    @Inject(ALERT_NOTIFIER) private readonly alerts: AlertNotifier,
    @Inject(CHECKOUT_JOBS_CONFIG) private readonly config: CheckoutJobsConfig,
  ) {}

  async execute(cmd: ExpireReservationsCommand): Promise<ExpireReservationsResult> {
    const now = this.clock.now();
    const limit = cmd.batchSize ?? this.config.expirerBatchSize;
    const result: ExpireReservationsResult = { expired: [], paid: [], deferred: [] };
    const { purchases } = this.uow.repos;

    for (const purchase of await purchases.findDueForExpiration('RESERVED', now, limit)) {
      if (await this.uow.run((repos) => expireAndRelease(repos, purchase, now))) result.expired.push(purchase.id);
    }

    for (const purchase of await purchases.findDueForExpiration('PAYMENT_PENDING', now, limit)) {
      await this.settlePending(purchase, now, result);
    }
    return result;
  }

  private async settlePending(purchase: Purchase, now: Date, result: ExpireReservationsResult): Promise<void> {
    let found: GatewayPayment[];
    try {
      found = await this.gateway.findPaymentsByReference(purchase.id);
    } catch {
      const graceEnd = purchase.expiresAt.getTime() + this.config.expirerGatewayGraceMinutes * 60_000;
      if (now.getTime() < graceEnd) {
        result.deferred.push(purchase.id);
        return;
      }
      if (await this.uow.run((repos) => expireAndRelease(repos, purchase, now))) result.expired.push(purchase.id);
      return;
    }

    const outcome = await this.uow.run(async (repos) => {
      const applied = await applyFoundPayments(repos, finalPayments(found), 'expirer', now);
      const alerts: Alert[] = applied.flatMap((r) => r.alerts);
      if (applied.some((r) => r.outcome === 'PAID')) return { kind: 'paid' as const, alerts };
      // Bloquea la fila: un webhook concurrente aplica antes o después, nunca a la vez.
      const current = await repos.purchases.findByIdForUpdate(purchase.id);
      if (current?.status === 'PAYMENT_PENDING' && (await expireAndRelease(repos, current, now))) {
        return { kind: 'expired' as const, alerts };
      }
      return { kind: 'unchanged' as const, alerts };
    });

    // Alertas después del commit (llamadas externas).
    for (const alert of outcome.alerts) await this.alerts.notify(alert);
    if (outcome.kind === 'paid') result.paid.push(purchase.id);
    if (outcome.kind === 'expired') result.expired.push(purchase.id);
  }
}

/** EXPIRED condicional + devolución del stock, en la transacción recibida. false = otro ganó. */
async function expireAndRelease(repos: TransactionalRepositories, purchase: Purchase, now: Date): Promise<boolean> {
  assertTransition(purchase.status, 'EXPIRED');
  if (!(await repos.purchases.expire(purchase.id, purchase.status, now))) return false;
  await repos.sectors.release(purchase.sectorId, purchase.quantity);
  return true;
}
