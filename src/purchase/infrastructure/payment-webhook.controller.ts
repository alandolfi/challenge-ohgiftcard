import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  RawBodyRequest,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import { CommandBus } from '@nestjs/cqrs';
import { Request } from 'express';
import { HandlePaymentWebhookCommand, HandlePaymentWebhookResult } from 'src/purchase/application/handle-payment-webhook/HandlePaymentWebhookCommand';
import { PurchaseAlert, PurchaseAlertCode } from 'src/purchase/domain/PurchaseAlert';
import { AlertNotifier, AlertSeverity } from 'src/shared/domain/AlertNotifier';
import { PaymentWebhookConfig } from 'src/purchase/infrastructure/PaymentWebhookConfig';
import { isValidWebhookSignature } from 'src/purchase/infrastructure/webhook-signature';

/**
 * Endpoint público de la pasarela. La firma se verifica ANTES de mirar el payload; aun firmado,
 * del payload solo se usa el id: el estado y el monto se re-consultan a la pasarela.
 * (Sin DTO a propósito: la pasarela manda campos que no usamos y no deben provocar 400.)
 */
@Controller('webhooks')
export class PaymentWebhookController {
  constructor(
    private readonly commandBus: CommandBus,
    private readonly webhookConfig: PaymentWebhookConfig,
    private readonly alerts: AlertNotifier,
  ) {}

  @Post('payments')
  @HttpCode(HttpStatus.OK)
  async handle(
    @Req() req: RawBodyRequest<Request>,
    @Headers('x-signature') signature: string | undefined,
    @Body() body: unknown,
  ): Promise<HandlePaymentWebhookResult> {
    if (!isValidWebhookSignature(this.webhookConfig.secret, req.rawBody, signature)) {
      await this.alerts.notify({
        severity: AlertSeverity.WARNING,
        code: PurchaseAlertCode.WEBHOOK_INVALID_SIGNATURE,
        detail: `Webhook de pagos con firma inválida desde ${req.ip ?? 'desconocido'}`,
      } satisfies PurchaseAlert);
      throw new UnauthorizedException('Firma inválida');
    }
    const paymentId = (body as { paymentId?: unknown } | undefined)?.paymentId;
    if (typeof paymentId !== 'string' || paymentId.length === 0 || paymentId.length > 128) {
      throw new BadRequestException('paymentId requerido');
    }
    return this.commandBus.execute(new HandlePaymentWebhookCommand(paymentId));
  }
}
