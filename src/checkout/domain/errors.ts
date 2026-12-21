export class DomainError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export class SoldOutError extends DomainError {
  constructor() {
    super('SOLD_OUT', 'No hay stock suficiente en el sector');
  }
}

export class ActivePurchaseExistsError extends DomainError {
  constructor(readonly activePurchaseId: string | null) {
    super('ACTIVE_PURCHASE_EXISTS', 'Ya tenés una compra en curso para este evento');
  }
}

export class TicketLimitExceededError extends DomainError {
  constructor(max: number) {
    super('TICKET_LIMIT_EXCEEDED', `Superás el máximo de ${max} entradas por cuenta para este evento`);
  }
}

export class IdempotencyKeyReusedError extends DomainError {
  constructor() {
    super('IDEMPOTENCY_KEY_REUSED', 'La Idempotency-Key ya se usó con otro pedido');
  }
}

export class NotFoundError extends DomainError {
  constructor(what: string) {
    super('NOT_FOUND', `${what} no encontrado`);
  }
}

export class PurchaseExpiredError extends DomainError {
  constructor() {
    super('PURCHASE_EXPIRED', 'La reserva venció');
  }
}

export class PurchaseNotPayableError extends DomainError {
  constructor(status: string) {
    super('PURCHASE_NOT_PAYABLE', `La compra no admite iniciar un pago (estado ${status})`);
  }
}

export class PaymentInProgressError extends DomainError {
  constructor() {
    super('PAYMENT_IN_PROGRESS', 'Ya se está creando el pago de esta compra; reintentá en unos segundos');
  }
}

export class PaymentGatewayUnavailableError extends DomainError {
  constructor() {
    super('PAYMENT_GATEWAY_UNAVAILABLE', 'La pasarela de pagos no respondió; reintentá');
  }
}

export class InvalidRequestError extends DomainError {
  constructor(message: string) {
    super('INVALID_REQUEST', message);
  }
}
