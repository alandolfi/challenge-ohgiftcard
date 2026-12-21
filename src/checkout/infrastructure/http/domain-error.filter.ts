import { ArgumentsHost, Catch, ExceptionFilter, HttpStatus } from '@nestjs/common';
import { Response } from 'express';
import { ActivePurchaseExistsError, DomainError } from '../../domain/errors';

const STATUS_BY_CODE: Record<string, number> = {
  SOLD_OUT: HttpStatus.CONFLICT,
  ACTIVE_PURCHASE_EXISTS: HttpStatus.CONFLICT,
  TICKET_LIMIT_EXCEEDED: HttpStatus.UNPROCESSABLE_ENTITY,
  IDEMPOTENCY_KEY_REUSED: HttpStatus.UNPROCESSABLE_ENTITY,
  PURCHASE_EXPIRED: HttpStatus.CONFLICT,
  PURCHASE_NOT_PAYABLE: HttpStatus.CONFLICT,
  PAYMENT_IN_PROGRESS: HttpStatus.CONFLICT,
  // 503: el cliente (o la pasarela, en el webhook) reintenta.
  PAYMENT_GATEWAY_UNAVAILABLE: HttpStatus.SERVICE_UNAVAILABLE,
  NOT_FOUND: HttpStatus.NOT_FOUND,
  INVALID_REQUEST: HttpStatus.BAD_REQUEST,
};

/** Traduce errores de dominio a HTTP sin que el dominio conozca HTTP. */
@Catch(DomainError)
export class DomainErrorFilter implements ExceptionFilter {
  catch(error: DomainError, host: ArgumentsHost): void {
    const body: Record<string, unknown> = { code: error.code, message: error.message };
    if (error instanceof ActivePurchaseExistsError) body.activePurchaseId = error.activePurchaseId;
    host
      .switchToHttp()
      .getResponse<Response>()
      .status(STATUS_BY_CODE[error.code] ?? HttpStatus.BAD_REQUEST)
      .json(body);
  }
}
