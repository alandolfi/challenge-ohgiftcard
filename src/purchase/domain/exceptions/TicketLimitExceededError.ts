import { Unprocessable } from 'src/shared/domain/exceptions/Unprocessable';

export class TicketLimitExceededError extends Unprocessable {
  constructor(max: number) {
    super('TICKET_LIMIT_EXCEEDED', `Superás el máximo de ${max} entradas por cuenta para este evento`);
  }
}
