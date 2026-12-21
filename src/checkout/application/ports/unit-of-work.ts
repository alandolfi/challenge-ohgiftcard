import {
  OutboxRepository,
  PaymentInboxRepository,
  PaymentRepository,
  PurchaseRepository,
  SectorRepository,
} from './repositories';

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
export interface UnitOfWork {
  run<T>(work: (repos: TransactionalRepositories) => Promise<T>): Promise<T>;
  /** Repositorios fuera de transacción, para lecturas previas sin lock. */
  readonly repos: TransactionalRepositories;
}

export const UNIT_OF_WORK = Symbol('UnitOfWork');
