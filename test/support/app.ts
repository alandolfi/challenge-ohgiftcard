import { CommandBus, QueryBus } from '@nestjs/cqrs';
import { Test } from '@nestjs/testing';
import { CheckoutModule } from '../../src/checkout/checkout.module';
import { ALERT_NOTIFIER } from '../../src/checkout/application/ports/alert-notifier';
import { CLOCK, Clock } from '../../src/checkout/application/ports/clock';
import { PAYMENT_GATEWAY } from '../../src/checkout/application/ports/payment-gateway';
import { TICKET_ISSUER } from '../../src/checkout/application/ports/ticket-issuer';
import { InMemoryAlertNotifier } from '../../src/checkout/infrastructure/fakes/in-memory-alert-notifier';
import { InMemoryPaymentGateway } from '../../src/checkout/infrastructure/fakes/in-memory-payment-gateway';
import { InMemoryTicketIssuer } from '../../src/checkout/infrastructure/fakes/in-memory-ticket-issuer';
import { PAYMENT_WEBHOOK_SECRET, signWebhookBody } from '../../src/checkout/infrastructure/http/webhook-signature';
import { PG_POOL } from '../../src/shared/db/database.module';
import { configureApp } from '../../src/app.setup';
import { TestDatabase } from './database';

/** Reloj controlable: los tests mueven el tiempo sin esperar. */
export class FakeClock implements Clock {
  constructor(private current = new Date('2025-01-01T12:00:00Z')) {}
  now(): Date {
    return new Date(this.current);
  }
  advanceMinutes(minutes: number): void {
    this.current = new Date(this.current.getTime() + minutes * 60_000);
  }
  advanceSeconds(seconds: number): void {
    this.current = new Date(this.current.getTime() + seconds * 1_000);
  }
}

export const TEST_WEBHOOK_SECRET = 'test-webhook-secret';

/** Arma el módulo real de Nest (buses, handlers, adaptadores pg) contra el Postgres del test. */
export async function createTestApp(db: TestDatabase) {
  const clock = new FakeClock();
  const gateway = new InMemoryPaymentGateway();
  const alerts = new InMemoryAlertNotifier();
  const issuer = new InMemoryTicketIssuer();
  const moduleRef = await Test.createTestingModule({ imports: [CheckoutModule] })
    .overrideProvider(PG_POOL)
    .useValue(db.pool)
    .overrideProvider(CLOCK)
    .useValue(clock)
    .overrideProvider(PAYMENT_GATEWAY)
    .useValue(gateway)
    .overrideProvider(ALERT_NOTIFIER)
    .useValue(alerts)
    .overrideProvider(TICKET_ISSUER)
    .useValue(issuer)
    .overrideProvider(PAYMENT_WEBHOOK_SECRET)
    .useValue(TEST_WEBHOOK_SECRET)
    .compile();
  const app = configureApp(moduleRef.createNestApplication({ rawBody: true }));
  await app.init();
  return {
    moduleRef: app,
    http: app.getHttpServer(),
    clock,
    gateway,
    alerts,
    issuer,
    sign: (rawBody: string) => signWebhookBody(TEST_WEBHOOK_SECRET, rawBody),
    commandBus: moduleRef.get(CommandBus),
    queryBus: moduleRef.get(QueryBus),
  };
}
