import { CommandHandler, ICommandHandler } from '@nestjs/cqrs';
import { NotFoundError } from 'src/purchase/domain/exceptions/NotFoundError';
import { PaymentGatewayUnavailableError } from 'src/purchase/domain/exceptions/PaymentGatewayUnavailableError';
import { PaymentInProgressError } from 'src/purchase/domain/exceptions/PaymentInProgressError';
import { PurchaseExpiredError } from 'src/purchase/domain/exceptions/PurchaseExpiredError';
import { PurchaseNotPayableError } from 'src/purchase/domain/exceptions/PurchaseNotPayableError';
import { Payment } from 'src/purchase/domain/Payment';
import { Purchase } from 'src/purchase/domain/Purchase';
import { Clock } from 'src/shared/domain/Clock';
import { GatewayPayment, PaymentGateway } from 'src/purchase/domain/PaymentGateway';
import { UnitOfWork } from 'src/purchase/domain/UnitOfWork';
import { StartPaymentCommand, StartPaymentResult } from './StartPaymentCommand';

/**
 * Cuánto dura el lease de "estoy creando el pago" (debe superar el timeout del adaptador de la
 * pasarela). Mientras dura, otro dispositivo recibe PAYMENT_IN_PROGRESS en vez de crear otro pago.
 */
export const PAYMENT_ATTEMPT_LEASE_MS = 30_000;

/**
 * Inicia (o retoma) el pago de una compra (plan §4, paso 2). Idempotente: nunca crea un segundo
 * pago en la pasarela si ya hay uno usable, y nunca crea uno sin antes buscar por referencia
 * cuando un intento anterior pudo haberlo creado (timeout, S22).
 *
 * Ninguna transacción queda abierta durante la llamada a la pasarela: el claim y el registro del
 * pago son sentencias atómicas separadas, y el lease en la compra coordina a los concurrentes.
 */
@CommandHandler(StartPaymentCommand)
export class StartPaymentHandler implements ICommandHandler<StartPaymentCommand, StartPaymentResult> {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
    private readonly gateway: PaymentGateway,
  ) {}

  async execute(cmd: StartPaymentCommand): Promise<StartPaymentResult> {
    const { purchases } = this.uow.repos;
    const purchase = await purchases.findById(cmd.purchaseId);
    // Una compra ajena responde igual que una inexistente: no revela ids de otras cuentas.
    if (!purchase || purchase.userId !== cmd.userId) throw new NotFoundError('Compra');

    const now = this.clock.now();
    const leaseUntil = new Date(now.getTime() + PAYMENT_ATTEMPT_LEASE_MS);

    if (purchase.status === 'RESERVED') {
      if (purchase.expiresAt <= now) throw new PurchaseExpiredError();
      const claimed = await purchases.claimForPayment(purchase.id, now, leaseUntil);
      // Recién reclamada: no hubo intento previo, se crea directo.
      if (claimed) return this.createPayment(claimed, leaseUntil);
      // Otro dispositivo ganó el claim (o venció justo): se decide con el estado actual.
      return this.resume((await purchases.findById(purchase.id))!, now, leaseUntil);
    }
    return this.resume(purchase, now, leaseUntil);
  }

  /** La compra ya está (o debería estar) en PAYMENT_PENDING. */
  private async resume(purchase: Purchase, now: Date, leaseUntil: Date): Promise<StartPaymentResult> {
    if (purchase.status === 'RESERVED' || purchase.status === 'EXPIRED') throw new PurchaseExpiredError();
    if (purchase.status !== 'PAYMENT_PENDING') throw new PurchaseNotPayableError(purchase.status);
    if (purchase.expiresAt <= now) throw new PurchaseExpiredError();

    const usable = usablePayment(await this.uow.repos.payments.findByPurchase(purchase.id));
    if (usable) return toResult(purchase, usable);

    // Sin pago usable registrado: solo quien tenga el lease consulta/crea en la pasarela.
    if (!(await this.uow.repos.purchases.acquirePaymentAttempt(purchase.id, now, leaseUntil))) {
      const meanwhile = usablePayment(await this.uow.repos.payments.findByPurchase(purchase.id));
      if (meanwhile) return toResult(purchase, meanwhile);
      throw new PaymentInProgressError();
    }

    // Un intento anterior pudo haber creado el pago y perdido la respuesta: buscar antes de crear.
    let found: GatewayPayment[];
    try {
      found = await this.gateway.findPaymentsByReference(purchase.id);
    } catch {
      await this.uow.repos.purchases.releasePaymentAttempt(purchase.id, leaseUntil);
      throw new PaymentGatewayUnavailableError();
    }
    for (const gp of found) {
      // PENDING/APPROVED quedan CREATED (el aprobado lo aplica webhook o reconciliador); los que ya
      // no se pueden pagar quedan REJECTED para no ofrecerlos de nuevo.
      if (gp.status === 'REFUNDED') continue;
      const status = gp.status === 'PENDING' || gp.status === 'APPROVED' ? 'CREATED' : 'REJECTED';
      await this.record(purchase, gp.paymentId, gp.amountCents, gp.checkoutUrl, status);
    }
    const reusable = found.find((gp) => gp.status === 'PENDING') ?? found.find((gp) => gp.status === 'APPROVED');
    if (reusable) {
      await this.uow.repos.purchases.releasePaymentAttempt(purchase.id, leaseUntil);
      return toResult(purchase, { paymentId: reusable.paymentId, checkoutUrl: reusable.checkoutUrl });
    }
    return this.createPayment(purchase, leaseUntil);
  }

  /** Requiere tener el lease. Monto SIEMPRE calculado por el servidor (el de la compra). */
  private async createPayment(purchase: Purchase, leaseUntil: Date): Promise<StartPaymentResult> {
    let created: { paymentId: string; checkoutUrl: string };
    try {
      created = await this.gateway.createPayment({
        amountCents: purchase.amountCents,
        reference: purchase.id,
        expiresAt: purchase.expiresAt,
      });
    } catch {
      // La compra queda en PAYMENT_PENDING: el reintento buscará por referencia (S22).
      await this.uow.repos.purchases.releasePaymentAttempt(purchase.id, leaseUntil);
      throw new PaymentGatewayUnavailableError();
    }
    await this.record(purchase, created.paymentId, purchase.amountCents, created.checkoutUrl, 'CREATED');
    await this.uow.repos.purchases.releasePaymentAttempt(purchase.id, leaseUntil);
    return toResult(purchase, created);
  }

  private async record(
    purchase: Purchase,
    paymentId: string,
    amountCents: number,
    checkoutUrl: string,
    status: 'CREATED' | 'REJECTED',
  ): Promise<void> {
    await this.uow.repos.payments.insertIfAbsent({ paymentId, purchaseId: purchase.id, amountCents, status, checkoutUrl });
  }
}

/** Un pago todavía pagable (CREATED) o ya aprobado (el webhook lo aplicará): no se crea otro. */
function usablePayment(payments: Payment[]): Payment | undefined {
  return payments.find((p) => p.status === 'CREATED' && p.checkoutUrl) ?? payments.find((p) => p.status === 'APPROVED');
}

function toResult(purchase: Purchase, payment: { paymentId: string; checkoutUrl: string | null }): StartPaymentResult {
  return {
    purchaseId: purchase.id,
    status: purchase.status,
    paymentId: payment.paymentId,
    checkoutUrl: payment.checkoutUrl ?? '',
    expiresAt: purchase.expiresAt,
  };
}
