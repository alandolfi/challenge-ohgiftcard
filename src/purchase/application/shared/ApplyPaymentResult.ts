import { Payment, PaymentStatus, SETTLED_PAYMENT_STATUSES, sourcesOf } from 'src/purchase/domain/Payment';
import { assertTransition, Purchase, PurchaseStatus } from 'src/purchase/domain/Purchase';
import { Money } from 'src/purchase/domain/value-objects/Money';
import { OutboxMessageType } from 'src/purchase/domain/OutboxRepository';
import { PurchaseAlert, PurchaseAlertCode } from 'src/purchase/domain/PurchaseAlert';
import { GatewayPayment, GatewayPaymentStatus } from 'src/purchase/domain/PaymentGateway';
import { TransactionalRepositories } from 'src/purchase/domain/UnitOfWork';
import { AlertSeverity } from 'src/shared/domain/AlertNotifier';

export enum PaymentOutcome {
  /** El pago ganó: compra PAID + emisión encolada. */
  PAID = 'PAID',
  /** Pago tardío con stock y límite: re-reserva + PAID. */
  LATE_PAID = 'LATE_PAID',
  /** Pago tardío sin stock o sin límite: reembolso de ese pago. */
  LATE_REFUNDED = 'LATE_REFUNDED',
  /** La compra ya tenía su pago (o ya no admite uno): reembolso del extra. */
  EXTRA_REFUNDED = 'EXTRA_REFUNDED',
  /** Monto o referencia inválidos: reembolso + alerta crítica. */
  MISMATCH_REFUNDED = 'MISMATCH_REFUNDED',
  /** Pago rechazado: no cambia la compra. */
  REJECTED = 'REJECTED',
  /** Duplicado: este pago ya se resolvió. */
  ALREADY_APPLIED = 'ALREADY_APPLIED',
  /** La pasarela todavía no lo da por aprobado/rechazado. */
  NOT_FINAL = 'NOT_FINAL',
  /** Aprobado con referencia que no es ninguna compra: se registra y reembolsa. */
  ORPHAN_REFUNDED = 'ORPHAN_REFUNDED',
  /** No aprobado y la referencia no corresponde a ninguna compra. */
  UNKNOWN_REFERENCE = 'UNKNOWN_REFERENCE',
}

export interface ApplyPaymentResult {
  outcome: PaymentOutcome;
  purchaseId: string | null;
  paymentId: string;
  /** Alertas a emitir DESPUÉS del commit (son llamadas externas). */
  alerts: PurchaseAlert[];
}

/** Pagos cuyo dinero todavía no tiene destino decidido (ni ganador ni reembolso). */
const UNSETTLED: readonly PaymentStatus[] = [PaymentStatus.CREATED, PaymentStatus.REJECTED];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Lógica ÚNICA para aplicar el resultado de un pago re-consultado a la pasarela (plan §4,
 * "Aplicar un pago aprobado"). La comparten webhook, reconciliador y expirador.
 *
 * `now` es el reloj de la aplicación: fecha de creación de los mensajes de outbox que encole.
 *
 * Debe correr dentro de UnitOfWork.run. Bloquea la fila de la compra al empezar: todos los pagos
 * de una misma compra se aplican de a uno, así "gana el primer pago APROBADO" y cada decisión se
 * toma sobre el estado ya confirmado por la anterior. Las transiciones condicionales siguen siendo
 * la garantía de que nada se aplica dos veces.
 */
export async function applyPaymentResult(
  repos: TransactionalRepositories,
  gp: GatewayPayment,
  now: Date,
): Promise<ApplyPaymentResult> {
  const recorded = await repos.payments.findById(gp.paymentId);
  const purchase = await findAndLockPurchase(repos, gp, recorded);
  if (!purchase) return handleOrphanPayment(repos, gp, recorded, now);

  const payment = await ensurePaymentRecorded(repos, gp, purchase);
  if (gp.status === GatewayPaymentStatus.REJECTED) return markRejected(repos, gp, purchase);
  if (gp.status !== GatewayPaymentStatus.APPROVED) return result(gp, PaymentOutcome.NOT_FINAL, purchase.id);
  if (isSettled(payment)) return result(gp, PaymentOutcome.ALREADY_APPLIED, purchase.id);
  if (!matchesPurchase(gp, purchase)) return refundMismatch(repos, gp, purchase, payment, now);

  return HANDLER_BY_STATUS[purchase.status](repos, gp, purchase, payment, now);
}

type ApprovedPaymentHandler = (
  repos: TransactionalRepositories,
  gp: GatewayPayment,
  purchase: Purchase,
  payment: Payment,
  now: Date,
) => Promise<ApplyPaymentResult>;

/** Qué hacer con un pago aprobado según el estado de la compra. Un estado sin entrada no compila. */
const HANDLER_BY_STATUS: Record<PurchaseStatus, ApprovedPaymentHandler> = {
  [PurchaseStatus.RESERVED]: acceptPayment,
  [PurchaseStatus.PAYMENT_PENDING]: acceptPayment,
  [PurchaseStatus.EXPIRED]: handleLatePayment,
  // La compra ya tuvo su pago ganador.
  [PurchaseStatus.PAID]: refundExtraPayment,
  [PurchaseStatus.ISSUED]: refundExtraPayment,
  [PurchaseStatus.REFUND_PENDING]: refundExtraPayment,
  [PurchaseStatus.REFUNDED]: refundExtraPayment,
};

// --- Encontrar la compra y registrar el pago ---

/** La compra sale de NUESTRO registro del pago si existe; si no, de la referencia de la pasarela. */
async function findAndLockPurchase(
  repos: TransactionalRepositories,
  gp: GatewayPayment,
  recorded: Payment | null,
): Promise<Purchase | null> {
  const purchaseId = recorded?.purchaseId ?? referencedPurchaseId(gp);
  return purchaseId ? repos.purchases.findByIdForUpdate(purchaseId) : null;
}

/** La referencia viene de afuera: solo se usa si tiene forma de id. */
function referencedPurchaseId(gp: GatewayPayment): string | null {
  return UUID.test(gp.reference) ? gp.reference : null;
}

/** El webhook puede llegar antes de que StartPayment registre el pago: quien llega primero lo inserta. */
async function ensurePaymentRecorded(
  repos: TransactionalRepositories,
  gp: GatewayPayment,
  purchase: Purchase,
): Promise<Payment> {
  await repos.payments.insertIfAbsent({
    paymentId: gp.paymentId,
    purchaseId: purchase.id,
    amountCents: gp.amountCents,
    status: PaymentStatus.CREATED,
    checkoutUrl: gp.checkoutUrl,
  });
  return (await repos.payments.findById(gp.paymentId)) as Payment;
}

// --- Un caso por función ---

/**
 * Pago sin compra. Cobrado ⇒ entradas o devolución (S2): si está aprobado se registra huérfano
 * (purchase_id NULL) directo en REFUND_PENDING y se encola su reembolso.
 */
async function handleOrphanPayment(
  repos: TransactionalRepositories,
  gp: GatewayPayment,
  recorded: Payment | null,
  now: Date,
): Promise<ApplyPaymentResult> {
  if (gp.status !== GatewayPaymentStatus.APPROVED) return result(gp, PaymentOutcome.UNKNOWN_REFERENCE, null);
  if (recorded && isSettled(recorded)) return result(gp, PaymentOutcome.ALREADY_APPLIED, null);

  await repos.payments.insertIfAbsent({
    paymentId: gp.paymentId,
    purchaseId: null,
    amountCents: gp.amountCents,
    status: PaymentStatus.REFUND_PENDING,
    checkoutUrl: gp.checkoutUrl,
  });
  await enqueueRefund(repos, gp.paymentId, null, now);
  return result(gp, PaymentOutcome.ORPHAN_REFUNDED, null, [
    {
      severity: AlertSeverity.CRITICAL,
      code: PurchaseAlertCode.PAYMENT_MISMATCH,
      paymentId: gp.paymentId,
      detail: `Pago ${gp.status} por ${gp.amountCents} con referencia desconocida "${gp.reference}": se reembolsa`,
    },
  ]);
}

/** Un rechazo no cancela la compra: se puede reintentar mientras la ventana siga abierta. */
async function markRejected(
  repos: TransactionalRepositories,
  gp: GatewayPayment,
  purchase: Purchase,
): Promise<ApplyPaymentResult> {
  await repos.payments.transition(gp.paymentId, [PaymentStatus.CREATED], PaymentStatus.REJECTED);
  return result(gp, PaymentOutcome.REJECTED, purchase.id);
}

async function refundMismatch(
  repos: TransactionalRepositories,
  gp: GatewayPayment,
  purchase: Purchase,
  payment: Payment,
  now: Date,
): Promise<ApplyPaymentResult> {
  await refund(repos, purchase, payment, now);
  return result(gp, PaymentOutcome.MISMATCH_REFUNDED, purchase.id, [
    {
      severity: AlertSeverity.CRITICAL,
      code: PurchaseAlertCode.PAYMENT_MISMATCH,
      purchaseId: purchase.id,
      paymentId: payment.paymentId,
      detail: `Pago aprobado por ${gp.amountCents} con referencia "${gp.reference}"; ` +
        `la compra espera ${purchase.amountCents}`,
    },
  ]);
}

async function acceptPayment(
  repos: TransactionalRepositories,
  gp: GatewayPayment,
  purchase: Purchase,
  payment: Payment,
  now: Date,
): Promise<ApplyPaymentResult> {
  await win(repos, purchase, payment, now);
  return result(gp, PaymentOutcome.PAID, purchase.id);
}

/** La reserva ya venció: se vuelve a reservar si se puede; si no, se devuelve la plata (S13 v2). */
async function handleLatePayment(
  repos: TransactionalRepositories,
  gp: GatewayPayment,
  purchase: Purchase,
  payment: Payment,
  now: Date,
): Promise<ApplyPaymentResult> {
  if (await tryReserveAgain(repos, purchase)) {
    await win(repos, purchase, payment, now);
    return result(gp, PaymentOutcome.LATE_PAID, purchase.id);
  }
  await refund(repos, purchase, payment, now);
  return result(gp, PaymentOutcome.LATE_REFUNDED, purchase.id);
}

async function refundExtraPayment(
  repos: TransactionalRepositories,
  gp: GatewayPayment,
  purchase: Purchase,
  payment: Payment,
  now: Date,
): Promise<ApplyPaymentResult> {
  await refund(repos, purchase, payment, now);
  return result(gp, PaymentOutcome.EXTRA_REFUNDED, purchase.id);
}

// --- Reglas ---

function isSettled(payment: Payment): boolean {
  return SETTLED_PAYMENT_STATUSES.includes(payment.status);
}

function matchesPurchase(gp: GatewayPayment, purchase: Purchase): boolean {
  return gp.reference === purchase.id && sameAmount(gp.amountCents, purchase.amountCents);
}

/** Re-reserva solo si se sigue cumpliendo el límite por cuenta y hay stock. */
async function tryReserveAgain(repos: TransactionalRepositories, purchase: Purchase): Promise<boolean> {
  // El lock por cuenta serializa con ReserveTickets: la compra EXPIRED no está cubierta por el
  // índice de compra activa, así que sin él ambos validarían el límite sin verse.
  await repos.purchases.lockAccount(purchase.userId, purchase.eventId);
  const sector = await repos.sectors.findForReservation(purchase.sectorId);
  const held = await repos.purchases.countHeldTickets(purchase.userId, purchase.eventId);
  if (!sector || held + purchase.quantity > sector.maxTicketsPerAccount) return false;
  return repos.sectors.tryReserve(purchase.sectorId, purchase.quantity);
}

function sameAmount(paidCents: number, expectedCents: number): boolean {
  if (!Number.isSafeInteger(paidCents) || paidCents < 0) return false;
  return Money.ofCents(paidCents).equals(Money.ofCents(expectedCents));
}

// --- Los dos finales de un pago aprobado: gana o se devuelve ---

/** El pago gana: compra → PAID, pago → APPROVED y emisión encolada, todo en la misma transacción. */
async function win(repos: TransactionalRepositories, purchase: Purchase, payment: Payment, now: Date): Promise<void> {
  assertTransition(purchase.status, PurchaseStatus.PAID);
  // Con la fila bloqueada, perder alguna de estas transiciones indica un bug: abortar todo.
  if (!(await repos.purchases.transition(purchase.id, purchase.status, PurchaseStatus.PAID))) {
    throw new Error(`Purchase ${purchase.id} changed while locked`);
  }
  if (!(await repos.payments.transition(payment.paymentId, sourcesOf(PaymentStatus.APPROVED), PaymentStatus.APPROVED))) {
    throw new Error(`Payment ${payment.paymentId} changed while its purchase was locked`);
  }
  await repos.outbox.enqueue({
    type: OutboxMessageType.ISSUE_TICKETS,
    purchaseId: purchase.id,
    paymentId: payment.paymentId,
    dedupeKey: `issue:${purchase.id}`,
    now,
  });
}

/** Solo el PAGO pasa a REFUND_PENDING; la compra conserva su estado (plan §5). */
async function refund(repos: TransactionalRepositories, purchase: Purchase, payment: Payment, now: Date): Promise<void> {
  await repos.payments.transition(payment.paymentId, UNSETTLED, PaymentStatus.REFUND_PENDING);
  await enqueueRefund(repos, payment.paymentId, purchase.id, now);
}

async function enqueueRefund(
  repos: TransactionalRepositories,
  paymentId: string,
  purchaseId: string | null,
  now: Date,
): Promise<void> {
  await repos.outbox.enqueue({
    type: OutboxMessageType.REFUND_PAYMENT,
    purchaseId,
    paymentId,
    dedupeKey: `refund:${paymentId}`,
    now,
  });
}

function result(
  gp: GatewayPayment,
  outcome: PaymentOutcome,
  purchaseId: string | null,
  alerts: PurchaseAlert[] = [],
): ApplyPaymentResult {
  return { outcome, purchaseId, paymentId: gp.paymentId, alerts };
}
