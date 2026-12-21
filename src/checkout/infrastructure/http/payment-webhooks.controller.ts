import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  RawBodyRequest,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import { CommandBus } from '@nestjs/cqrs';
import { Request } from 'express';
import {
  HandlePaymentWebhookCommand,
  HandlePaymentWebhookResult,
} from '../../application/commands/handle-payment-webhook/handle-payment-webhook.command';
import { ALERT_NOTIFIER, AlertNotifier } from '../../application/ports/alert-notifier';
import { isValidWebhookSignature, PAYMENT_WEBHOOK_SECRET } from './webhook-signature';

/**
 * Endpoint público de la pasarela. La firma se verifica ANTES de mirar el payload; aun firmado,
 * del payload solo se usa el id: el estado y el monto se re-consultan a la pasarela.
 * (Sin DTO a propósito: la pasarela manda campos que no usamos y no deben provocar 400.)
 */
@Controller('webhooks')
export class PaymentWebhooksController {
  constructor(
    private readonly commandBus: CommandBus,
    @Inject(PAYMENT_WEBHOOK_SECRET) private readonly secret: string,
    @Inject(ALERT_NOTIFIER) private readonly alerts: AlertNotifier,
  ) {}

  @Post('payments')
  @HttpCode(HttpStatus.OK)
  async handle(
    @Req() req: RawBodyRequest<Request>,
    @Headers('x-signature') signature: string | undefined,
    @Body() body: unknown,
  ): Promise<HandlePaymentWebhookResult> {
    if (!isValidWebhookSignature(this.secret, req.rawBody, signature)) {
      await this.alerts.notify({
        severity: 'warning',
        code: 'WEBHOOK_INVALID_SIGNATURE',
        detail: `Webhook de pagos con firma inválida desde ${req.ip ?? 'desconocido'}`,
      });
      throw new UnauthorizedException('Firma inválida');
    }
    const paymentId = (body as { paymentId?: unknown } | undefined)?.paymentId;
    if (typeof paymentId !== 'string' || paymentId.length === 0 || paymentId.length > 128) {
      throw new BadRequestException('paymentId requerido');
    }
    return this.commandBus.execute(new HandlePaymentWebhookCommand(paymentId));
  }
}
