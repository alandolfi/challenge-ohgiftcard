/** El webhook ya pasó la verificación de firma; solo se usa el id (el resto del payload no se confía). */
export class HandlePaymentWebhookCommand {
  constructor(readonly paymentId: string) {}
}

export interface HandlePaymentWebhookResult {
  outcome: string;
}
