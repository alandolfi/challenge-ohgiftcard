import { ExpireReservationsCommand } from '../src/checkout/application/commands/expire-reservations/expire-reservations.command';
import { HandlePaymentWebhookCommand } from '../src/checkout/application/commands/handle-payment-webhook/handle-payment-webhook.command';
import { ReserveTicketsCommand } from '../src/checkout/application/commands/reserve-tickets/reserve-tickets.command';
import { StartPaymentCommand } from '../src/checkout/application/commands/start-payment/start-payment.command';
import { GatewayPayment } from '../src/checkout/application/ports/payment-gateway';
import { createTestApp } from './support/app';
import { TestDatabase } from './support/database';

/**
 * Regresión del peor caso verificado en T5 (L23), forzado de forma determinista: el expirador
 * consulta la pasarela y recibe "pending"; ANTES de que abra su transacción, la persona paga y el
 * webhook se aplica completo (PAID + ISSUE_TICKETS). Recién entonces corre el paso de expirar, que
 * debe re-leer la compra con lock y no tocarla.
 */
describe('ExpireReservations — interleaving with a webhook between lookup and expire', () => {
  const db = new TestDatabase();
  let app: Awaited<ReturnType<typeof createTestApp>>;

  beforeAll(async () => {
    await db.start();
    app = await createTestApp(db);
  });
  afterAll(async () => {
    await app?.moduleRef.close();
    await db.stop();
  });
  beforeEach(async () => {
    await db.reset();
    app.gateway.reset();
    app.alerts.clear();
  });
  afterEach(() => jest.restoreAllMocks());

  it('lookup says pending, then the webhook applies the approval, then expire runs → stays PAID, one ISSUE_TICKETS, stock held', async () => {
    const capacity = 10;
    const { sectorId } = await db.seedEvent({ capacity });
    const { purchaseId } = await app.commandBus.execute(new ReserveTicketsCommand('alice', sectorId, 2, 'key-alice-1'));
    const { paymentId } = await app.commandBus.execute(new StartPaymentCommand('alice', purchaseId));
    app.clock.advanceMinutes(15); // vence la ventana: el expirador la toma

    const steps: string[] = [];
    const lookup = app.gateway.findPaymentsByReference.bind(app.gateway);
    jest.spyOn(app.gateway, 'findPaymentsByReference').mockImplementationOnce(async (reference: string) => {
      const found: GatewayPayment[] = await lookup(reference); // la pasarela todavía dice PENDING
      steps.push(`lookup:${found.map((p) => p.status).join(',')}`);
      // Entre la consulta y el paso de expirar: la persona paga y el webhook se aplica entero.
      app.gateway.approve(paymentId);
      const webhook = await app.commandBus.execute(new HandlePaymentWebhookCommand(paymentId));
      steps.push(`webhook:${webhook.outcome}`);
      expect((await db.purchase(purchaseId)).status).toBe('PAID');
      return found;
    });

    const result = await app.commandBus.execute(new ExpireReservationsCommand());
    steps.push('expire-step-done');

    expect(steps).toEqual(['lookup:PENDING', 'webhook:PAID', 'expire-step-done']);
    expect(result).toEqual({ expired: [], paid: [], deferred: [] });
    expect((await db.purchase(purchaseId)).status).toBe('PAID');
    expect((await db.payments(purchaseId)).map((p) => [p.payment_id, p.status])).toEqual([[paymentId, 'APPROVED']]);
    expect((await db.outbox()).map((m) => [m.type, m.purchase_id, m.payment_id])).toEqual([
      ['ISSUE_TICKETS', purchaseId, paymentId],
    ]);
    expect((await db.inbox()).map((i) => [i.payment_id, i.payment_status, i.source])).toEqual([
      [paymentId, 'APPROVED', 'webhook'],
    ]);
    // El stock sigue retenido por la compra pagada: available + held == capacity, sin devolución.
    expect(await db.available(sectorId)).toBe(capacity - 2);
    expect((await db.available(sectorId)) + (await db.stockHeld(sectorId))).toBe(capacity);
    expect(app.alerts.sent).toEqual([]);

    // Una corrida posterior tampoco cambia nada.
    expect(await app.commandBus.execute(new ExpireReservationsCommand())).toEqual({ expired: [], paid: [], deferred: [] });
    expect((await db.outbox())).toHaveLength(1);
    expect(await db.available(sectorId)).toBe(capacity - 2);
  });
});
