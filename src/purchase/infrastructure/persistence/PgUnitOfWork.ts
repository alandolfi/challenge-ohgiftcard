import { Injectable } from '@nestjs/common';
import { Pool } from 'pg';
import { withTransaction } from 'src/shared/infrastructure/persistence/database';
import { TransactionalRepositories, UnitOfWork } from 'src/purchase/domain/UnitOfWork';
import { PgOutboxRepository } from 'src/purchase/infrastructure/persistence/PgOutboxRepository';
import { PgPaymentInboxRepository } from 'src/purchase/infrastructure/persistence/PgPaymentInboxRepository';
import { PgPaymentRepository } from 'src/purchase/infrastructure/persistence/PgPaymentRepository';
import { PgPurchaseRepository } from 'src/purchase/infrastructure/persistence/PgPurchaseRepository';
import { PgSectorRepository } from 'src/purchase/infrastructure/persistence/PgSectorRepository';
import { Queryable } from 'src/shared/infrastructure/persistence/Queryable';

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

  constructor(private readonly pool: Pool) {
    this.repos = reposFor(pool);
  }

  run<T>(work: (repos: TransactionalRepositories) => Promise<T>): Promise<T> {
    // Todos los repositorios comparten el MISMO client: BEGIN/COMMIT cubren todas sus queries.
    return withTransaction(this.pool, (client) => work(reposFor(client)));
  }
}
