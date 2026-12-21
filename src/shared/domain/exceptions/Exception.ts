/**
 * Base de las excepciones de dominio. El dominio no conoce HTTP: `AllExceptionsFilter` traduce cada
 * tipo genérico (NotFound, Conflict, ...) a su status. `code` es el código estable del contrato
 * (`{ code, message }`); `details` agrega campos extra al body (p. ej. `activePurchaseId`).
 */
export abstract class Exception extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = new.target.name;
  }
}
