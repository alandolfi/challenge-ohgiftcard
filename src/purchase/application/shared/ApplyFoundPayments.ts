import { GatewayPayment, GatewayPaymentStatus } from 'src/purchase/domain/PaymentGateway';
import { PaymentNotificationSource } from 'src/purchase/domain/PaymentInboxRepository';
import { TransactionalRepositories } from 'src/purchase/domain/UnitOfWork';
import { ApplyPaymentResult, applyPaymentResult, PaymentOutcome } from 'src/purchase/application/shared/ApplyPaymentResult';

/**
 * Pagos encontrados por referencia (expirador y reconciliador) que tienen resultado final. Los
 * aprobados van primero: "gana el primer pago aprobado". PENDING/EXPIRED/REFUNDED no se aplican.
 */
export function finalPayments(found: GatewayPayment[]): GatewayPayment[] {
  return [
    ...found.filter((gp) => gp.status === GatewayPaymentStatus.APPROVED),
    ...found.filter((gp) => gp.status === GatewayPaymentStatus.REJECTED),
  ];
}

/**
 * Aplica, dentro de la transacción recibida, cada pago con la lógica ÚNICA (la misma del webhook)
 * y deja la auditoría en payment_inbox con su origen.
 */
export async function applyFoundPayments(
  repos: TransactionalRepositories,
  payments: GatewayPayment[],
  source: PaymentNotificationSource,
  now: Date,
): Promise<ApplyPaymentResult[]> {
  const results: ApplyPaymentResult[] = [];
  for (const gp of payments) {
    await repos.paymentInbox.record(gp.paymentId, gp.status, source);
    results.push(await applyPaymentResult(repos, gp, now));
  }
  return results;
}

/** Resultados en los que un pago aprobado quedó resuelto en esta aplicación (ganó o se reembolsa). */
export const RESOLVED_APPROVED_OUTCOMES = [
  PaymentOutcome.PAID,
  PaymentOutcome.LATE_PAID,
  PaymentOutcome.LATE_REFUNDED,
  PaymentOutcome.EXTRA_REFUNDED,
  PaymentOutcome.MISMATCH_REFUNDED,
  PaymentOutcome.ORPHAN_REFUNDED,
];
