import { Payment, PaymentStatus } from 'src/purchase/domain/Payment';

export interface NewPayment {
  paymentId: string;
  /** null solo para un pago aprobado huérfano, que se registra para reembolsarlo. */
  purchaseId: string | null;
  amountCents: number;
  status: PaymentStatus;
  checkoutUrl: string | null;
}

export abstract class PaymentRepository {
  /** INSERT ... ON CONFLICT (payment_id) DO NOTHING. false = ya estaba registrado. */
  abstract insertIfAbsent(payment: NewPayment): Promise<boolean>;
  abstract findById(paymentId: string): Promise<Payment | null>;
  abstract findByPurchase(purchaseId: string): Promise<Payment[]>;
  /**
   * UPDATE ... WHERE status = ANY(from). false = ya estaba en otro estado.
   * Pasar a APPROVED marca además el pago como ganador (`won`), para siempre.
   */
  abstract transition(paymentId: string, from: readonly PaymentStatus[], to: PaymentStatus): Promise<boolean>;
}
