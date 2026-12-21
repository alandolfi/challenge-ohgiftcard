import { Conflict } from 'src/shared/domain/exceptions/Conflict';

export class ActivePurchaseExistsError extends Conflict {
  constructor(readonly activePurchaseId: string | null) {
    super('ACTIVE_PURCHASE_EXISTS', 'Ya tenés una compra en curso para este evento', { activePurchaseId });
  }
}
