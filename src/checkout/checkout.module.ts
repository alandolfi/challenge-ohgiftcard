import { Module } from '@nestjs/common';
import { CqrsModule } from '@nestjs/cqrs';
import { DatabaseModule } from '../shared/db/database.module';
import { ReserveTicketsHandler } from './application/commands/reserve-tickets/reserve-tickets.handler';
import { CLOCK, systemClock } from './application/ports/clock';
import { UNIT_OF_WORK } from './application/ports/unit-of-work';
import { PgUnitOfWork } from './infrastructure/persistence/pg-unit-of-work';
import { PurchasesController } from './infrastructure/http/purchases.controller';

/** Composición: acá (y solo acá) se conectan los puertos con sus adaptadores. */
@Module({
  imports: [CqrsModule, DatabaseModule],
  controllers: [PurchasesController],
  providers: [
    { provide: CLOCK, useValue: systemClock },
    { provide: UNIT_OF_WORK, useClass: PgUnitOfWork },
    ReserveTicketsHandler,
  ],
})
export class CheckoutModule {}
