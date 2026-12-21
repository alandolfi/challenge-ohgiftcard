import { OutboxRepository } from 'src/purchase/domain/OutboxRepository';
import { PaymentInboxRepository } from 'src/purchase/domain/PaymentInboxRepository';
import { PaymentRepository } from 'src/purchase/domain/PaymentRepository';
import { PurchaseRepository } from 'src/purchase/domain/PurchaseRepository';
import { SectorRepository } from 'src/purchase/domain/SectorRepository';

export interface TransactionalRepositories {
  sectors: SectorRepository;
  purchases: PurchaseRepository;
  payments: PaymentRepository;
  paymentInbox: PaymentInboxRepository;
  outbox: OutboxRepository;
}

/**
 * "Todo o nada": lo que se haga con los repositorios recibidos se confirma junto
 * o se deshace junto. El caso de uso no sabe que abajo hay una transacción de Postgres.
 */
export abstract class UnitOfWork {
  abstract run<T>(work: (repos: TransactionalRepositories) => Promise<T>): Promise<T>;
  /** Repositorios fuera de transacción, para lecturas previas sin lock. */
  abstract readonly repos: TransactionalRepositories;
}
