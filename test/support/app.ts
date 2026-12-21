import { CommandBus, QueryBus } from '@nestjs/cqrs';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import { configureApp } from 'src/app.setup';
import { AlertNotifier } from 'src/shared/domain/AlertNotifier';
import { Clock } from 'src/shared/domain/Clock';
import { PaymentGateway } from 'src/purchase/domain/PaymentGateway';
import { TicketIssuer } from 'src/purchase/domain/TicketIssuer';
import { InMemoryAlertNotifier } from 'src/shared/infrastructure/alerts/InMemoryAlertNotifier';
import { InMemoryPaymentGateway } from 'src/purchase/infrastructure/fakes/InMemoryPaymentGateway';
import { InMemoryTicketIssuer } from 'src/purchase/infrastructure/fakes/InMemoryTicketIssuer';
import { PaymentWebhookConfig } from 'src/purchase/infrastructure/PaymentWebhookConfig';
import { PurchaseModule } from 'src/purchase/infrastructure/purchase.module';
import { signWebhookBody } from 'src/purchase/infrastructure/webhook-signature';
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
  const moduleRef = await Test.createTestingModule({ imports: [PurchaseModule] })
    .overrideProvider(Pool)
    .useValue(db.pool)
    .overrideProvider(Clock)
    .useValue(clock)
    .overrideProvider(PaymentGateway)
    .useValue(gateway)
    .overrideProvider(AlertNotifier)
    .useValue(alerts)
    .overrideProvider(TicketIssuer)
    .useValue(issuer)
    .overrideProvider(PaymentWebhookConfig)
    .useValue(new PaymentWebhookConfig(TEST_WEBHOOK_SECRET))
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
