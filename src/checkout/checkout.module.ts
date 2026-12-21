import { Module } from '@nestjs/common';
import { CqrsModule } from '@nestjs/cqrs';
import { DatabaseModule } from '../shared/db/database.module';
import { ExpireReservationsHandler } from './application/commands/expire-reservations/expire-reservations.handler';
import { HandlePaymentWebhookHandler } from './application/commands/handle-payment-webhook/handle-payment-webhook.handler';
import { ProcessOutboxHandler } from './application/commands/process-outbox/process-outbox.handler';
import { ReconcilePaymentsHandler } from './application/commands/reconcile-payments/reconcile-payments.handler';
import { ReserveTicketsHandler } from './application/commands/reserve-tickets/reserve-tickets.handler';
import { StartPaymentHandler } from './application/commands/start-payment/start-payment.handler';
import { GetPurchaseStatusHandler } from './application/queries/get-purchase-status/get-purchase-status.handler';
import { PURCHASE_READ_MODEL } from './application/queries/ports/purchase-read-model';
import { CHECKOUT_JOBS_CONFIG, checkoutJobsConfigFromEnv } from './application/jobs-config';
import { ALERT_NOTIFIER } from './application/ports/alert-notifier';
import { CLOCK, systemClock } from './application/ports/clock';
import { PAYMENT_GATEWAY } from './application/ports/payment-gateway';
import { TICKET_ISSUER } from './application/ports/ticket-issuer';
import { UNIT_OF_WORK } from './application/ports/unit-of-work';
import { LogAlertNotifier } from './infrastructure/alerts/log-alert-notifier';
import { InMemoryPaymentGateway } from './infrastructure/fakes/in-memory-payment-gateway';
import { InMemoryTicketIssuer } from './infrastructure/fakes/in-memory-ticket-issuer';
import {
  CHECKOUT_SCHEDULER_CONFIG,
  CheckoutJobsScheduler,
  checkoutSchedulerConfigFromEnv,
} from './infrastructure/jobs/checkout-jobs.scheduler';
import { PaymentWebhooksController } from './infrastructure/http/payment-webhooks.controller';
import { PurchasesController } from './infrastructure/http/purchases.controller';
import { PAYMENT_WEBHOOK_SECRET, webhookSecretFromEnv } from './infrastructure/http/webhook-signature';
import { PgPurchaseReadModel } from './infrastructure/persistence/pg-purchase-read-model';
import { PgUnitOfWork } from './infrastructure/persistence/pg-unit-of-work';

/** Composición: acá (y solo acá) se conectan los puertos con sus adaptadores. */
@Module({
  imports: [CqrsModule, DatabaseModule],
  controllers: [PurchasesController, PaymentWebhooksController],
  providers: [
    { provide: CLOCK, useValue: systemClock },
    { provide: UNIT_OF_WORK, useClass: PgUnitOfWork },
    // Lado query: SELECT directo a DTO sobre la base principal (read-your-writes).
    { provide: PURCHASE_READ_MODEL, useClass: PgPurchaseReadModel },
    // Pasarela simulada (S9): no hay pasarela real en este challenge.
    { provide: PAYMENT_GATEWAY, useFactory: () => new InMemoryPaymentGateway() },
    // Servicio QR simulado (S9): idempotente por clave y consultable por ella.
    { provide: TICKET_ISSUER, useFactory: () => new InMemoryTicketIssuer() },
    { provide: ALERT_NOTIFIER, useFactory: () => new LogAlertNotifier() },
    { provide: CHECKOUT_JOBS_CONFIG, useFactory: () => checkoutJobsConfigFromEnv() },
    { provide: CHECKOUT_SCHEDULER_CONFIG, useFactory: () => checkoutSchedulerConfigFromEnv() },
    { provide: PAYMENT_WEBHOOK_SECRET, useFactory: () => webhookSecretFromEnv() },
    ReserveTicketsHandler,
    StartPaymentHandler,
    HandlePaymentWebhookHandler,
    ExpireReservationsHandler,
    ReconcilePaymentsHandler,
    ProcessOutboxHandler,
    GetPurchaseStatusHandler,
    // Registrado pero inactivo: solo main.ts lo arranca (los tests disparan los jobs a mano).
    CheckoutJobsScheduler,
  ],
})
export class CheckoutModule {}
