import { ArgumentsHost, Catch, ExceptionFilter, HttpStatus } from '@nestjs/common';
import { Response } from 'express';
import { Conflict } from 'src/shared/domain/exceptions/Conflict';
import { Exception } from 'src/shared/domain/exceptions/Exception';
import { InvalidArgument } from 'src/shared/domain/exceptions/InvalidArgument';
import { NotFound } from 'src/shared/domain/exceptions/NotFound';
import { ServiceUnavailable } from 'src/shared/domain/exceptions/ServiceUnavailable';
import { Unprocessable } from 'src/shared/domain/exceptions/Unprocessable';

/** Tipo genérico de excepción → status HTTP. El dominio solo elige el tipo; nunca conoce HTTP. */
const STATUS_BY_KIND: ReadonlyArray<[abstract new (...args: never[]) => Exception, number]> = [
  [NotFound, HttpStatus.NOT_FOUND],
  [InvalidArgument, HttpStatus.BAD_REQUEST],
  [Conflict, HttpStatus.CONFLICT],
  [Unprocessable, HttpStatus.UNPROCESSABLE_ENTITY],
  // 503: el cliente (o la pasarela, en el webhook) reintenta.
  [ServiceUnavailable, HttpStatus.SERVICE_UNAVAILABLE],
];

/**
 * Traduce las excepciones de dominio a HTTP con el body del contrato: `{ code, message }` más los
 * `details` de la excepción (p. ej. `activePurchaseId`). Solo atrapa `Exception`: las
 * `HttpException` de Nest (validación, 401, 404 de ruta) y los errores inesperados siguen con el
 * manejo por defecto de Nest.
 */
@Catch(Exception)
export class AllExceptionsFilter implements ExceptionFilter {
  catch(error: Exception, host: ArgumentsHost): void {
    const body: Record<string, unknown> = { code: error.code, message: error.message, ...error.details };
    const status = STATUS_BY_KIND.find(([kind]) => error instanceof kind)?.[1] ?? HttpStatus.BAD_REQUEST;
    host.switchToHttp().getResponse<Response>().status(status).json(body);
  }
}
