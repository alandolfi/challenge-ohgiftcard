import { Conflict } from 'src/shared/domain/exceptions/Conflict';

export class SoldOutError extends Conflict {
  constructor() {
    super('SOLD_OUT', 'No hay stock suficiente en el sector');
  }
}
