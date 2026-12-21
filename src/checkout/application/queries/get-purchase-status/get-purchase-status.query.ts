import { PurchaseStatusView } from '../ports/purchase-read-model';

/** Estado de una compra para su dueño (polling del front tras el redirect, plan §4 paso 3 y §9). */
export class GetPurchaseStatusQuery {
  constructor(
    readonly userId: string,
    readonly purchaseId: string,
  ) {}
}

export type GetPurchaseStatusResult = PurchaseStatusView;
