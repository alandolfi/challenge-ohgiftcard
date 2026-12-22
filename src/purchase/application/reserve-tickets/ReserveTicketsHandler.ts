import { createHash } from 'node:crypto';
import { CommandHandler, ICommandHandler } from '@nestjs/cqrs';
import { ActivePurchaseExistsError } from 'src/purchase/domain/exceptions/ActivePurchaseExistsError';
import { IdempotencyKeyReusedError } from 'src/purchase/domain/exceptions/IdempotencyKeyReusedError';
import { NotFoundError } from 'src/purchase/domain/exceptions/NotFoundError';
import { SoldOutError } from 'src/purchase/domain/exceptions/SoldOutError';
import { TicketLimitExceededError } from 'src/purchase/domain/exceptions/TicketLimitExceededError';
import { Purchase } from 'src/purchase/domain/Purchase';
import { PurchaseRepository } from 'src/purchase/domain/PurchaseRepository';
import { Money } from 'src/purchase/domain/value-objects/Money';
import { TicketQuantity } from 'src/purchase/domain/value-objects/TicketQuantity';
import { Clock } from 'src/shared/domain/Clock';
import { UnitOfWork } from 'src/purchase/domain/UnitOfWork';
import { ReserveTicketsCommand, ReserveTicketsResult } from './ReserveTicketsCommand';

/**
 * Reserva entradas de un sector (plan §4, paso 1).
 *
 * Orden deliberado dentro de la transacción: primero el INSERT (choca barato por Idempotency-Key
 * o compra activa), después el límite por cuenta y AL FINAL el decremento de stock, para tener
 * el lock de la fila caliente del sector el menor tiempo posible.
 */
@CommandHandler(ReserveTicketsCommand)
export class ReserveTicketsHandler implements ICommandHandler<ReserveTicketsCommand, ReserveTicketsResult> {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
  ) {}

  async execute(cmd: ReserveTicketsCommand): Promise<ReserveTicketsResult> {
    const requestHash = hashRequest(cmd.sectorId, cmd.quantity);

    // Un reintento de red con la misma clave devuelve lo mismo, aunque ya no haya stock.
    const previous = await this.uow.repos.purchases.findByIdempotencyKey(cmd.userId, cmd.idempotencyKey);
    if (previous) return replay(previous, requestHash);

    const sector = await this.uow.repos.sectors.findForReservation(cmd.sectorId);
    if (!sector) throw new NotFoundError('Sector');

    const quantity = TicketQuantity.of(cmd.quantity, sector.maxTicketsPerAccount);
    // Chequeo previo sin lock: sold-out es el caso dominante en el pico y no abre transacción.
    if (sector.available < quantity.value) throw new SoldOutError();

    const amount = Money.ofCents(sector.priceCents).times(quantity.value);
    const createdAt = this.clock.now();
    const expiresAt = new Date(createdAt.getTime() + sector.reservationTtlMinutes * 60_000);

    return this.uow.run(async ({ purchases, sectors }) => {
      // Serializa con la re-reserva por pago tardío de la misma cuenta (no la cubre el índice de
      // compra activa): así cada validación del límite ve las entradas confirmadas por la otra.
      await purchases.lockAccount(cmd.userId, sector.eventId);
      const purchase = await purchases.insertIfNoConflict({
        userId: cmd.userId,
        eventId: sector.eventId,
        sectorId: sector.id,
        quantity: quantity.value,
        amountCents: amount.cents,
        idempotencyKey: cmd.idempotencyKey,
        requestHash,
        expiresAt,
        createdAt,
      });

      if (!purchase) return resolveConflict(purchases, cmd, sector.eventId, requestHash);

      // Incluye la compra recién insertada.
      const held = await purchases.countHeldTickets(cmd.userId, sector.eventId);
      if (held > sector.maxTicketsPerAccount) throw new TicketLimitExceededError(sector.maxTicketsPerAccount);

      if (!(await sectors.tryReserve(sector.id, quantity.value))) throw new SoldOutError();

      return toResult(purchase);
    });
  }
}

/** No se pudo insertar: es el mismo pedido repetido, o la cuenta ya tiene una compra activa. */
async function resolveConflict(
  purchases: PurchaseRepository,
  cmd: ReserveTicketsCommand,
  eventId: string,
  requestHash: string,
): Promise<ReserveTicketsResult> {
  const sameKey = await purchases.findByIdempotencyKey(cmd.userId, cmd.idempotencyKey);
  if (sameKey) return replay(sameKey, requestHash);
  const active = await purchases.findActive(cmd.userId, eventId);
  throw new ActivePurchaseExistsError(active?.id ?? null);
}

function hashRequest(sectorId: string, quantity: number): string {
  return createHash('sha256').update(`${sectorId}:${quantity}`).digest('hex');
}

function replay(previous: Purchase & { requestHash: string }, requestHash: string): ReserveTicketsResult {
  if (previous.requestHash !== requestHash) throw new IdempotencyKeyReusedError();
  return toResult(previous);
}

function toResult(p: Purchase): ReserveTicketsResult {
  return {
    purchaseId: p.id,
    status: p.status,
    quantity: p.quantity,
    amountCents: p.amountCents,
    expiresAt: p.expiresAt,
  };
}
