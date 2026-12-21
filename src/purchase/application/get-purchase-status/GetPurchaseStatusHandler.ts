import { IQueryHandler, QueryHandler } from '@nestjs/cqrs';
import { NotFoundError } from 'src/purchase/domain/exceptions/NotFoundError';
import { PurchaseReadModel } from 'src/purchase/domain/PurchaseReadModel';
import { GetPurchaseStatusQuery, GetPurchaseStatusResult } from './GetPurchaseStatusQuery';

/**
 * Lado query de CQRS liviano: no pasa por dominio ni UnitOfWork, solo lee el DTO de la base
 * principal. Una compra ajena responde igual que una inexistente (404, no revela ids de otras cuentas).
 */
@QueryHandler(GetPurchaseStatusQuery)
export class GetPurchaseStatusHandler implements IQueryHandler<GetPurchaseStatusQuery, GetPurchaseStatusResult> {
  constructor(private readonly readModel: PurchaseReadModel) {}

  async execute(query: GetPurchaseStatusQuery): Promise<GetPurchaseStatusResult> {
    const view = await this.readModel.findStatusForOwner(query.purchaseId, query.userId);
    if (!view) throw new NotFoundError('Compra');
    return view;
  }
}
