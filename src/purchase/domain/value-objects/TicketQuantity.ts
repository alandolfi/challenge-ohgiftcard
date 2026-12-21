import { InvalidRequestError } from 'src/purchase/domain/exceptions/InvalidRequestError';

/** Cantidad de entradas de una compra: entero entre 1 y el límite por cuenta del evento. */
export class TicketQuantity {
  private constructor(readonly value: number) {}

  static of(value: number, maxPerAccount: number): TicketQuantity {
    if (!Number.isInteger(value) || value < 1 || value > maxPerAccount) {
      throw new InvalidRequestError(`La cantidad debe ser un entero entre 1 y ${maxPerAccount}`);
    }
    return new TicketQuantity(value);
  }
}
