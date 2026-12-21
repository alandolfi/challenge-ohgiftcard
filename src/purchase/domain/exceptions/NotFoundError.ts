import { NotFound } from 'src/shared/domain/exceptions/NotFound';

export class NotFoundError extends NotFound {
  constructor(what: string) {
    super('NOT_FOUND', `${what} no encontrado`);
  }
}
