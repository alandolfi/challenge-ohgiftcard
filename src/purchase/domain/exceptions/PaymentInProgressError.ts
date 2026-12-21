import { Conflict } from 'src/shared/domain/exceptions/Conflict';

export class PaymentInProgressError extends Conflict {
  constructor() {
    super('PAYMENT_IN_PROGRESS', 'Ya se está creando el pago de esta compra; reintentá en unos segundos');
  }
}
