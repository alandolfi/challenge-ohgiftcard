export class StartPaymentCommand {
  constructor(
    readonly userId: string,
    readonly purchaseId: string,
  ) {}
}

export interface StartPaymentResult {
  purchaseId: string;
  status: string;
  paymentId: string;
  checkoutUrl: string;
  expiresAt: Date;
}
