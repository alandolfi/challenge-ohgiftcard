import { Conflict } from 'src/shared/domain/exceptions/Conflict';

export class PurchaseExpiredError extends Conflict {
  constructor() {
    super('PURCHASE_EXPIRED', 'La reserva venció');
  }
}
