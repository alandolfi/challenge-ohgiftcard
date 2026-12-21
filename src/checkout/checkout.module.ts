import { Module } from '@nestjs/common';
import { CqrsModule } from '@nestjs/cqrs';
import { DatabaseModule } from '../shared/db/database.module';
import { ExpireReservationsHandler } from './application/commands/expire-reservations/expire-reservations.handler';
import { HandlePaymentWebhookHandler } from './application/commands/handle-payment-webhook/handle-payment-webhook.handler';
import { ReconcilePaymentsHandler } from './application/commands/reconcile-payments/reconcile-payments.handler';
import { ReserveTicketsHandler } from './application/commands/reserve-tickets/reserve-tickets.handler';
import { StartPaymentHandler } from './application/commands/start-payment/start-payment.handler';
import { CHECKOUT_JOBS_CONFIG, checkoutJobsConfigFromEnv } from './application/jobs-config';
import { ALERT_NOTIFIER } from './application/ports/alert-notifier';
import { CLOCK, systemClock } from './application/ports/clock';
import { PAYMENT_GATEWAY } from './application/ports/payment-gateway';
import { UNIT_OF_WORK } from './application/ports/unit-of-work';
import { LogAlertNotifier } from './infrastructure/alerts/log-alert-notifier';
import { InMemoryPaymentGateway } from './infrastructure/fakes/in-memory-payment-gateway';
import {
  CHECKOUT_SCHEDULER_CONFIG,
  CheckoutJobsScheduler,
  checkoutSchedulerConfigFromEnv,
} from './infrastructure/jobs/checkout-jobs.scheduler';
import { PaymentWebhooksController } from './infrastructure/http/payment-webhooks.controller';
import { PurchasesController } from './infrastructure/http/purchases.controller';
import { DEV_WEBHOOK_SECRET, PAYMENT_WEBHOOK_SECRET } from './infrastructure/http/webhook-signature';
import { PgUnitOfWork } from './infrastructure/persistence/pg-unit-of-work';

/** Composición: acá (y solo acá) se conectan los puertos con sus adaptadores. */
@Module({
  imports: [CqrsModule, DatabaseModule],
  controllers: [PurchasesController, PaymentWebhooksController],
  providers: [
    { provide: CLOCK, useValue: systemClock },
    { provide: UNIT_OF_WORK, useClass: PgUnitOfWork },
    // Pasarela simulada (S9): no hay pasarela real en este challenge.
    { provide: PAYMENT_GATEWAY, useFactory: () => new InMemoryPaymentGateway() },
    { provide: ALERT_NOTIFIER, useFactory: () => new LogAlertNotifier() },
    { provide: CHECKOUT_JOBS_CONFIG, useFactory: () => checkoutJobsConfigFromEnv() },
    { provide: CHECKOUT_SCHEDULER_CONFIG, useFactory: () => checkoutSchedulerConfigFromEnv() },
    {
      provide: PAYMENT_WEBHOOK_SECRET,
      useFactory: () => {
        const secret = process.env.PAYMENT_WEBHOOK_SECRET;
        // En producción no se arranca sin secreto: un default conocido permitiría firmar webhooks falsos.
        if (!secret && process.env.NODE_ENV === 'production') {
          throw new Error('PAYMENT_WEBHOOK_SECRET is required in production');
        }
        return secret ?? DEV_WEBHOOK_SECRET;
      },
    },
    ReserveTicketsHandler,
    StartPaymentHandler,
    HandlePaymentWebhookHandler,
    ExpireReservationsHandler,
    ReconcilePaymentsHandler,
    // Registrado pero inactivo: solo main.ts lo arranca (los tests disparan los jobs a mano).
    CheckoutJobsScheduler,
  ],
})
export class CheckoutModule {}
