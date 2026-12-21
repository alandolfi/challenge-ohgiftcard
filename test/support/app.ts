import { CommandBus, QueryBus } from '@nestjs/cqrs';
import { Test } from '@nestjs/testing';
import { CheckoutModule } from '../../src/checkout/checkout.module';
import { CLOCK, Clock } from '../../src/checkout/application/ports/clock';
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
}

/** Arma el módulo real de Nest (buses, handlers, adaptadores pg) contra el Postgres del test. */
export async function createTestApp(db: TestDatabase) {
  const clock = new FakeClock();
  const moduleRef = await Test.createTestingModule({ imports: [CheckoutModule] })
    .overrideProvider(PG_POOL)
    .useValue(db.pool)
    .overrideProvider(CLOCK)
    .useValue(clock)
    .compile();
  const app = configureApp(moduleRef.createNestApplication());
  await app.init();
  return {
    moduleRef: app,
    http: app.getHttpServer(),
    clock,
    commandBus: moduleRef.get(CommandBus),
    queryBus: moduleRef.get(QueryBus),
  };
}
