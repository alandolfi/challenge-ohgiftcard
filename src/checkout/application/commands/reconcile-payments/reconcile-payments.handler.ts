import { Inject } from '@nestjs/common';
import { CommandHandler, ICommandHandler } from '@nestjs/cqrs';
import { CHECKOUT_JOBS_CONFIG, CheckoutJobsConfig } from '../../jobs-config';
import { ALERT_NOTIFIER, AlertNotifier } from '../../ports/alert-notifier';
import { CLOCK, Clock } from '../../ports/clock';
import { GatewayPayment, PAYMENT_GATEWAY, PaymentGateway } from '../../ports/payment-gateway';
import { UNIT_OF_WORK, UnitOfWork } from '../../ports/unit-of-work';
import {
  applyFoundPayments,
  finalPayments,
  RESOLVED_APPROVED_OUTCOMES,
} from '../../services/apply-found-payments';
import { ReconcilePaymentsCommand, ReconcilePaymentsResult } from './reconcile-payments.command';

/**
 * Reconciliador (plan §6): cubre el webhook que nunca llega y el pago creado cuya respuesta se
 * perdió. Solo consulta compras con pago iniciado (PAYMENT_PENDING y EXPIRED dentro de la ventana,
 * 24 h por defecto) para no chocar con el rate limit de la pasarela (plan §8).
 *
 * Por compra: consulta por referencia fuera de transacción y aplica en UNA transacción los pagos
 * aprobados y rechazados con la lógica única (la misma del webhook). Es idempotente y seguro en
 * paralelo con el webhook: las transiciones condicionales, el lock de la fila de la compra y
 * outbox.dedupe_key garantizan una sola transición y una sola emisión.
 */
@CommandHandler(ReconcilePaymentsCommand)
export class ReconcilePaymentsHandler implements ICommandHandler<ReconcilePaymentsCommand, ReconcilePaymentsResult> {
  constructor(
    @Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
    @Inject(ALERT_NOTIFIER) private readonly alerts: AlertNotifier,
    @Inject(CHECKOUT_JOBS_CONFIG) private readonly config: CheckoutJobsConfig,
  ) {}

  async execute(cmd: ReconcilePaymentsCommand): Promise<ReconcilePaymentsResult> {
    const now = this.clock.now();
    const since = new Date(now.getTime() - this.config.reconcilerWindowHours * 3_600_000);
    const limit = cmd.batchSize ?? this.config.reconcilerBatchSize;
    const { purchases } = this.uow.repos;
    const candidates = await purchases.findReconcilable(since, limit);
    const result: ReconcilePaymentsResult = { checked: candidates.length, applied: [], failed: [] };

    for (const purchase of candidates) {
      let found: GatewayPayment[];
      try {
        found = await this.gateway.findPaymentsByReference(purchase.id);
      } catch {
        result.failed.push(purchase.id);
        await purchases.markReconciled(purchase.id, now);
        continue;
      }
      const toApply = finalPayments(found);
      if (toApply.length > 0) {
        const applied = await this.uow.run((repos) => applyFoundPayments(repos, toApply, 'reconciler', now));
        for (const alert of applied.flatMap((r) => r.alerts)) await this.alerts.notify(alert);
        if (applied.some((r) => RESOLVED_APPROVED_OUTCOMES.includes(r.outcome))) result.applied.push(purchase.id);
      }
      await purchases.markReconciled(purchase.id, now);
    }
    return result;
  }
}
