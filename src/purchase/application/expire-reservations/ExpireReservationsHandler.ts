import { CommandHandler, ICommandHandler } from '@nestjs/cqrs';
import { assertTransition, Purchase, PurchaseStatus } from 'src/purchase/domain/Purchase';
import { PurchaseJobsConfig } from 'src/purchase/application/shared/PurchaseJobsConfig';
import { AlertNotifier } from 'src/shared/domain/AlertNotifier';
import { PurchaseAlert } from 'src/purchase/domain/PurchaseAlert';
import { Clock } from 'src/shared/domain/Clock';
import { GatewayPayment, PaymentGateway } from 'src/purchase/domain/PaymentGateway';
import { TransactionalRepositories, UnitOfWork } from 'src/purchase/domain/UnitOfWork';
import { applyFoundPayments, finalPayments } from 'src/purchase/application/shared/ApplyFoundPayments';
import { PaymentOutcome } from 'src/purchase/application/shared/ApplyPaymentResult';
import { ExpireReservationsCommand, ExpireReservationsResult } from './ExpireReservationsCommand';

interface Settlement {
  kind: 'paid' | 'expired' | 'unchanged';
  /** Alertas a emitir DESPUÉS del commit (son llamadas externas). */
  alerts: PurchaseAlert[];
}

/**
 * Expirador (plan §5). Por corrida procesa, en lotes acotados y de a una compra por transacción:
 *
 *  - RESERVED vencida → EXPIRED + devolución de stock en la misma transacción. La transición es
 *    condicional: si un pago aprobado la movió antes, el expirador pierde y no toca el stock.
 *  - PAYMENT_PENDING vencida → PRIMERO consulta la pasarela por referencia (fuera de toda
 *    transacción). Con la respuesta, en UNA transacción: aplica los pagos con resultado final con
 *    la lógica única (aprobado → PAID, el stock queda) y, si la compra sigue PAYMENT_PENDING,
 *    EXPIRED + devolución de stock. Si la pasarela no responde, la deja para la próxima corrida
 *    hasta expires_at + gracia; pasada la gracia expira igual (el stock nunca queda retenido por
 *    una caída de la pasarela; un pago posterior entra como pago tardío).
 */
@CommandHandler(ExpireReservationsCommand)
export class ExpireReservationsHandler implements ICommandHandler<ExpireReservationsCommand, ExpireReservationsResult> {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
    private readonly gateway: PaymentGateway,
    private readonly alerts: AlertNotifier,
    private readonly config: PurchaseJobsConfig,
  ) {}

  async execute(cmd: ExpireReservationsCommand): Promise<ExpireReservationsResult> {
    const now = this.clock.now();
    const limit = cmd.batchSize ?? this.config.expirerBatchSize;
    const result: ExpireReservationsResult = { expired: [], paid: [], deferred: [] };
    const { purchases } = this.uow.repos;

    for (const purchase of await purchases.findDueForExpiration(PurchaseStatus.RESERVED, now, limit)) {
      await this.expire(purchase, now, result);
    }

    for (const purchase of await purchases.findDueForExpiration(PurchaseStatus.PAYMENT_PENDING, now, limit)) {
      await this.settlePending(purchase, now, result);
    }
    return result;
  }

  private async expire(purchase: Purchase, now: Date, result: ExpireReservationsResult): Promise<void> {
    if (await this.uow.run((repos) => expireAndRelease(repos, purchase, now))) result.expired.push(purchase.id);
  }

  /** Venció con el pago iniciado: antes de liberar el stock se pregunta si pagó. */
  private async settlePending(purchase: Purchase, now: Date, result: ExpireReservationsResult): Promise<void> {
    const found = await this.findGatewayPayments(purchase);
    if (!found) return this.handleGatewayDown(purchase, now, result);

    const settlement = await this.uow.run((repos) => settle(repos, purchase, found, now));

    for (const alert of settlement.alerts) await this.alerts.notify(alert);
    if (settlement.kind === 'paid') result.paid.push(purchase.id);
    if (settlement.kind === 'expired') result.expired.push(purchase.id);
  }

  /** null = la pasarela no respondió. */
  private async findGatewayPayments(purchase: Purchase): Promise<GatewayPayment[] | null> {
    try {
      return await this.gateway.findPaymentsByReference(purchase.id);
    } catch {
      return null;
    }
  }

  /** Dentro de la gracia espera a la próxima corrida; pasada la gracia, expira igual. */
  private async handleGatewayDown(purchase: Purchase, now: Date, result: ExpireReservationsResult): Promise<void> {
    const graceEnd = purchase.expiresAt.getTime() + this.config.expirerGatewayGraceMinutes * 60_000;
    if (now.getTime() < graceEnd) {
      result.deferred.push(purchase.id);
      return;
    }
    await this.expire(purchase, now, result);
  }
}

/** Aplica los pagos encontrados y, si ninguno ganó, expira la compra. Todo en la transacción recibida. */
async function settle(
  repos: TransactionalRepositories,
  purchase: Purchase,
  found: GatewayPayment[],
  now: Date,
): Promise<Settlement> {
  const applied = await applyFoundPayments(repos, finalPayments(found), 'expirer', now);
  const alerts: PurchaseAlert[] = applied.flatMap((r) => r.alerts);
  if (applied.some((r) => r.outcome === PaymentOutcome.PAID)) return { kind: 'paid', alerts };

  // Bloquea la fila: un webhook concurrente aplica antes o después, nunca a la vez.
  const current = await repos.purchases.findByIdForUpdate(purchase.id);
  if (current?.status !== PurchaseStatus.PAYMENT_PENDING) return { kind: 'unchanged', alerts };
  const expired = await expireAndRelease(repos, current, now);
  return { kind: expired ? 'expired' : 'unchanged', alerts };
}

/** EXPIRED condicional + devolución del stock, en la transacción recibida. false = otro ganó. */
async function expireAndRelease(repos: TransactionalRepositories, purchase: Purchase, now: Date): Promise<boolean> {
  assertTransition(purchase.status, PurchaseStatus.EXPIRED);
  if (!(await repos.purchases.expire(purchase.id, purchase.status, now))) return false;
  await repos.sectors.release(purchase.sectorId, purchase.quantity);
  return true;
}
