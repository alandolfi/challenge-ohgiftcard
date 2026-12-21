import { CommandHandler, ICommandHandler } from '@nestjs/cqrs';
import { NotFoundError } from 'src/purchase/domain/exceptions/NotFoundError';
import { PaymentGatewayUnavailableError } from 'src/purchase/domain/exceptions/PaymentGatewayUnavailableError';
import { AlertNotifier } from 'src/shared/domain/AlertNotifier';
import { Clock } from 'src/shared/domain/Clock';
import { GatewayPayment, PaymentGateway } from 'src/purchase/domain/PaymentGateway';
import { UnitOfWork } from 'src/purchase/domain/UnitOfWork';
import { applyPaymentResult } from 'src/purchase/application/shared/ApplyPaymentResult';
import { HandlePaymentWebhookCommand, HandlePaymentWebhookResult } from './HandlePaymentWebhookCommand';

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
    private readonly uow: UnitOfWork,
    private readonly gateway: PaymentGateway,
    private readonly alerts: AlertNotifier,
    private readonly clock: Clock,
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
