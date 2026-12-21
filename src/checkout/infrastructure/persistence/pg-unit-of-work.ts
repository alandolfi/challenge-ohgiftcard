import { Inject, Injectable } from '@nestjs/common';
import { Pool } from 'pg';
import { withTransaction } from '../../../shared/db/database';
import { PG_POOL } from '../../../shared/db/database.module';
import { TransactionalRepositories, UnitOfWork } from '../../application/ports/unit-of-work';
import { PgOutboxRepository } from './pg-outbox.repository';
import { PgPaymentInboxRepository } from './pg-payment-inbox.repository';
import { PgPaymentRepository } from './pg-payment.repository';
import { PgPurchaseRepository } from './pg-purchase.repository';
import { PgSectorRepository } from './pg-sector.repository';
import { Queryable } from './queryable';

function reposFor(db: Queryable): TransactionalRepositories {
  return {
    sectors: new PgSectorRepository(db),
    purchases: new PgPurchaseRepository(db),
    payments: new PgPaymentRepository(db),
    paymentInbox: new PgPaymentInboxRepository(db),
    outbox: new PgOutboxRepository(db),
  };
}

@Injectable()
export class PgUnitOfWork implements UnitOfWork {
  readonly repos: TransactionalRepositories;

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {
    this.repos = reposFor(pool);
  }

  run<T>(work: (repos: TransactionalRepositories) => Promise<T>): Promise<T> {
    // Todos los repositorios comparten el MISMO client: BEGIN/COMMIT cubren todas sus queries.
    return withTransaction(this.pool, (client) => work(reposFor(client)));
  }
}
