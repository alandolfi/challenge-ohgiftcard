export class ReserveTicketsCommand {
  constructor(
    readonly userId: string,
    readonly sectorId: string,
    readonly quantity: number,
    readonly idempotencyKey: string,
  ) {}
}

export interface ReserveTicketsResult {
  purchaseId: string;
  status: string;
  quantity: number;
  amountCents: number;
  expiresAt: Date;
}
