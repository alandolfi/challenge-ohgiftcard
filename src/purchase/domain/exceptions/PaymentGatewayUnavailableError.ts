import { ServiceUnavailable } from 'src/shared/domain/exceptions/ServiceUnavailable';

export class PaymentGatewayUnavailableError extends ServiceUnavailable {
  constructor() {
    super('PAYMENT_GATEWAY_UNAVAILABLE', 'La pasarela de pagos no respondió; reintentá');
  }
}
