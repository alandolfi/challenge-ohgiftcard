import { Unprocessable } from 'src/shared/domain/exceptions/Unprocessable';

export class IdempotencyKeyReusedError extends Unprocessable {
  constructor() {
    super('IDEMPOTENCY_KEY_REUSED', 'La Idempotency-Key ya se usó con otro pedido');
  }
}
