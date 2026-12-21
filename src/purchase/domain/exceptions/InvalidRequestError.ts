import { InvalidArgument } from 'src/shared/domain/exceptions/InvalidArgument';

export class InvalidRequestError extends InvalidArgument {
  constructor(message: string) {
    super('INVALID_REQUEST', message);
  }
}
