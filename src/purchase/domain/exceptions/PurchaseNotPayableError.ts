import { Conflict } from 'src/shared/domain/exceptions/Conflict';

export class PurchaseNotPayableError extends Conflict {
  constructor(status: string) {
    super('PURCHASE_NOT_PAYABLE', `La compra no admite iniciar un pago (estado ${status})`);
  }
}
