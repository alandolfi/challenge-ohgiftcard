export type PaymentNotificationSource = 'webhook' | 'reconciler' | 'expirer';

/** Solo auditoría: no decide nada (el dedupe lo dan las transiciones y outbox.dedupe_key). */
export abstract class PaymentInboxRepository {
  abstract record(paymentId: string, paymentStatus: string, source: PaymentNotificationSource): Promise<void>;
}
