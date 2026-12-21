import { Inject } from '@nestjs/common';
import { CommandHandler, ICommandHandler } from '@nestjs/cqrs';
import { NotFoundError, PaymentGatewayUnavailableError } from '../../../domain/errors';
import { ALERT_NOTIFIER, AlertNotifier } from '../../ports/alert-notifier';
import { CLOCK, Clock } from '../../ports/clock';
import { GatewayPayment, PAYMENT_GATEWAY, PaymentGateway } from '../../ports/payment-gateway';
import { UNIT_OF_WORK, UnitOfWork } from '../../ports/unit-of-work';
import { applyPaymentResult } from '../../services/apply-payment-result';
import { HandlePaymentWebhookCommand, HandlePaymentWebhookResult } from './handle-payment-webhook.command';

/**
 * Webhook de la pasarela (plan §4, paso 4), después de verificar la firma:
 *  1. re-consulta el pago por id (fuera de transacción); si la pasarela no responde → error 5xx
 *     para que la pasarela reintente;
 *  2. en UNA transacción: auditoría en payment_inbox + lógica única de aplicación del pago;
 *  3. después del commit, alertas.
 */
@CommandHandler(HandlePaymentWebhookCommand)
export class HandlePaymentWebhookHandler
  implements ICommandHandler<HandlePaymentWebhookCommand, HandlePaymentWebhookResult>
{
  constructor(
    @Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
    @Inject(ALERT_NOTIFIER) private readonly alerts: AlertNotifier,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async execute(cmd: HandlePaymentWebhookCommand): Promise<HandlePaymentWebhookResult> {
    let payment: GatewayPayment | null;
    try {
      payment = await this.gateway.getPayment(cmd.paymentId);
    } catch {
      throw new PaymentGatewayUnavailableError();
    }
    if (!payment) throw new NotFoundError('Pago');
    const confirmed = payment;

    const result = await this.uow.run(async (repos) => {
      await repos.paymentInbox.record(confirmed.paymentId, confirmed.status, 'webhook');
      return applyPaymentResult(repos, confirmed, this.clock.now());
    });

    for (const alert of result.alerts) await this.alerts.notify(alert);
    return { outcome: result.outcome };
  }
}
