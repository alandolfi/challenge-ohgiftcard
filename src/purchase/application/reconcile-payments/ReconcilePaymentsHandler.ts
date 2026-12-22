import { CommandHandler, ICommandHandler } from '@nestjs/cqrs';
import { PurchaseJobsConfig } from 'src/purchase/application/shared/PurchaseJobsConfig';
import { AlertNotifier } from 'src/shared/domain/AlertNotifier';
import { Clock } from 'src/shared/domain/Clock';
import { GatewayPayment, PaymentGateway } from 'src/purchase/domain/PaymentGateway';
import { Purchase } from 'src/purchase/domain/Purchase';
import { UnitOfWork } from 'src/purchase/domain/UnitOfWork';
import { applyFoundPayments, finalPayments, RESOLVED_APPROVED_OUTCOMES } from 'src/purchase/application/shared/ApplyFoundPayments';
import { ReconcilePaymentsCommand, ReconcilePaymentsResult } from './ReconcilePaymentsCommand';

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
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
    private readonly gateway: PaymentGateway,
    private readonly alerts: AlertNotifier,
    private readonly config: PurchaseJobsConfig,
  ) {}

  async execute(cmd: ReconcilePaymentsCommand): Promise<ReconcilePaymentsResult> {
    const now = this.clock.now();
    const since = new Date(now.getTime() - this.config.reconcilerWindowHours * 3_600_000);
    const limit = cmd.batchSize ?? this.config.reconcilerBatchSize;
    const { purchases } = this.uow.repos;
    const candidates = await purchases.findReconcilable(since, limit);
    const result: ReconcilePaymentsResult = { checked: candidates.length, applied: [], failed: [] };

    for (const purchase of candidates) {
      await this.reconcile(purchase, now, result);
      // También si la pasarela falló: la próxima corrida empieza por las que hace más que no se miran.
      await purchases.markReconciled(purchase.id, now);
    }
    return result;
  }

  private async reconcile(purchase: Purchase, now: Date, result: ReconcilePaymentsResult): Promise<void> {
    const found = await this.findGatewayPayments(purchase);
    if (!found) {
      result.failed.push(purchase.id);
      return;
    }
    const toApply = finalPayments(found);
    if (toApply.length === 0) return;

    const applied = await this.uow.run((repos) => applyFoundPayments(repos, toApply, 'reconciler', now));
    for (const alert of applied.flatMap((r) => r.alerts)) await this.alerts.notify(alert);
    if (applied.some((r) => RESOLVED_APPROVED_OUTCOMES.includes(r.outcome))) result.applied.push(purchase.id);
  }

  /** null = la pasarela no respondió. */
  private async findGatewayPayments(purchase: Purchase): Promise<GatewayPayment[] | null> {
    try {
      return await this.gateway.findPaymentsByReference(purchase.id);
    } catch {
      return null;
    }
  }
}
