import { Module } from '@nestjs/common';
import { CqrsModule } from '@nestjs/cqrs';
import { DatabaseModule } from 'src/shared/infrastructure/persistence/database.module';
import { ExpireReservationsHandler } from 'src/purchase/application/expire-reservations/ExpireReservationsHandler';
import { GetPurchaseStatusHandler } from 'src/purchase/application/get-purchase-status/GetPurchaseStatusHandler';
import { HandlePaymentWebhookHandler } from 'src/purchase/application/handle-payment-webhook/HandlePaymentWebhookHandler';
import { ProcessOutboxHandler } from 'src/purchase/application/process-outbox/ProcessOutboxHandler';
import { ReconcilePaymentsHandler } from 'src/purchase/application/reconcile-payments/ReconcilePaymentsHandler';
import { ReserveTicketsHandler } from 'src/purchase/application/reserve-tickets/ReserveTicketsHandler';
import { PurchaseJobsConfig, purchaseJobsConfigFromEnv } from 'src/purchase/application/shared/PurchaseJobsConfig';
import { StartPaymentHandler } from 'src/purchase/application/start-payment/StartPaymentHandler';
import { AlertNotifier } from 'src/shared/domain/AlertNotifier';
import { Clock } from 'src/shared/domain/Clock';
import { PaymentGateway } from 'src/purchase/domain/PaymentGateway';
import { PurchaseReadModel } from 'src/purchase/domain/PurchaseReadModel';
import { TicketIssuer } from 'src/purchase/domain/TicketIssuer';
import { UnitOfWork } from 'src/purchase/domain/UnitOfWork';
import { LogAlertNotifier } from 'src/shared/infrastructure/alerts/LogAlertNotifier';
import { SystemClock } from 'src/shared/infrastructure/SystemClock';
import { InMemoryPaymentGateway } from 'src/purchase/infrastructure/fakes/InMemoryPaymentGateway';
import { InMemoryTicketIssuer } from 'src/purchase/infrastructure/fakes/InMemoryTicketIssuer';
import { PurchaseJobsScheduler } from 'src/purchase/infrastructure/jobs/PurchaseJobsScheduler';
import {
  PurchaseSchedulerConfig,
  purchaseSchedulerConfigFromEnv,
} from 'src/purchase/infrastructure/jobs/PurchaseSchedulerConfig';
import { PaymentWebhookController } from 'src/purchase/infrastructure/payment-webhook.controller';
import { PaymentWebhookConfig, webhookSecretFromEnv } from 'src/purchase/infrastructure/PaymentWebhookConfig';
import { PgPurchaseReadModel } from 'src/purchase/infrastructure/persistence/PgPurchaseReadModel';
import { PgUnitOfWork } from 'src/purchase/infrastructure/persistence/PgUnitOfWork';
import { PurchaseController } from 'src/purchase/infrastructure/purchase.controller';

/**
 * Composición: acá (y solo acá) se conectan los puertos (clases abstractas de `domain/`, usadas
 * como tokens de Nest) con sus adaptadores.
 */
@Module({
  imports: [CqrsModule, DatabaseModule],
  controllers: [PurchaseController, PaymentWebhookController],
  providers: [
    { provide: Clock, useClass: SystemClock },
    { provide: UnitOfWork, useClass: PgUnitOfWork },
    // Lado query: SELECT directo a DTO sobre la base principal (read-your-writes).
    { provide: PurchaseReadModel, useClass: PgPurchaseReadModel },
    // Pasarela simulada (S9): no hay pasarela real en este challenge.
    { provide: PaymentGateway, useFactory: () => new InMemoryPaymentGateway() },
    // Servicio QR simulado (S9): idempotente por clave y consultable por ella.
    { provide: TicketIssuer, useFactory: () => new InMemoryTicketIssuer() },
    { provide: AlertNotifier, useFactory: () => new LogAlertNotifier() },
    { provide: PurchaseJobsConfig, useFactory: () => purchaseJobsConfigFromEnv() },
    { provide: PurchaseSchedulerConfig, useFactory: () => purchaseSchedulerConfigFromEnv() },
    { provide: PaymentWebhookConfig, useFactory: () => new PaymentWebhookConfig(webhookSecretFromEnv()) },
    ReserveTicketsHandler,
    StartPaymentHandler,
    HandlePaymentWebhookHandler,
    ExpireReservationsHandler,
    ReconcilePaymentsHandler,
    ProcessOutboxHandler,
    GetPurchaseStatusHandler,
    // Registrado pero inactivo: solo main.ts lo arranca (los tests disparan los jobs a mano).
    PurchaseJobsScheduler,
  ],
})
export class PurchaseModule {}
