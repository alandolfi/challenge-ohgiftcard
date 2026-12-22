import {
  CreatePaymentInput,
  GatewayPayment,
  GatewayPaymentStatus,
  PaymentGateway,
} from 'src/purchase/domain/PaymentGateway';

export class GatewayError extends Error {}

/**
 * Pasarela simulada (S9: "podés simular la pasarela"). Configurable para reproducir fallas:
 * demora al crear, error antes de crear, timeout DESPUÉS de crear (el pago existe pero la
 * respuesta se pierde), caída total, caída solo de las consultas y cambios de estado/monto del
 * lado de la pasarela.
 *
 * Nunca envía webhooks por su cuenta: aprobar un pago (`approve`) solo cambia su estado. Así el
 * caso "el webhook nunca llega" es el default y cada test decide si y cuándo llega (y cuántas veces)
 * ejecutando el webhook a mano.
 */
export class InMemoryPaymentGateway implements PaymentGateway {
  private payments = new Map<string, GatewayPayment & { expiresAt: Date }>();
  private sequence = 0;
  private nextCreateFailure: 'error' | 'timeout' | null = null;

  createDelayMs = 0;
  /** true = toda consulta falla (pasarela caída). */
  unavailable = false;
  /** true = fallan solo las consultas (getPayment / findPaymentsByReference); crear sigue andando. */
  lookupUnavailable = false;
  /** true = fallan solo los reembolsos. */
  refundUnavailable = false;
  createCalls = 0;
  getCalls = 0;
  findByReferenceCalls = 0;
  refundCalls = 0;

  reset(): void {
    this.payments.clear();
    this.nextCreateFailure = null;
    this.createDelayMs = 0;
    this.unavailable = false;
    this.lookupUnavailable = false;
    this.refundUnavailable = false;
    this.createCalls = this.getCalls = this.findByReferenceCalls = this.refundCalls = 0;
  }

  /** 'error': falla sin crear. 'timeout': crea el pago y después falla. */
  failNextCreate(kind: 'error' | 'timeout'): void {
    this.nextCreateFailure = kind;
  }

  async createPayment(input: CreatePaymentInput): Promise<{ paymentId: string; checkoutUrl: string }> {
    this.createCalls++;
    if (this.createDelayMs) await new Promise((r) => setTimeout(r, this.createDelayMs));
    const failure = this.nextCreateFailure;
    this.nextCreateFailure = null;
    if (this.unavailable || failure === 'error') throw new GatewayError('gateway unavailable');

    const paymentId = `pay_${++this.sequence}_${Math.random().toString(36).slice(2, 8)}`;
    const payment = {
      paymentId,
      reference: input.reference,
      amountCents: input.amountCents,
      status: GatewayPaymentStatus.PENDING,
      checkoutUrl: `https://gateway.example/checkout/${paymentId}`,
      expiresAt: input.expiresAt,
    };
    this.payments.set(paymentId, payment);
    if (failure === 'timeout') throw new GatewayError('gateway timeout');
    return { paymentId, checkoutUrl: payment.checkoutUrl };
  }

  async getPayment(paymentId: string): Promise<GatewayPayment | null> {
    this.getCalls++;
    if (this.unavailable || this.lookupUnavailable) throw new GatewayError('gateway unavailable');
    const p = this.payments.get(paymentId);
    return p ? toPublic(p) : null;
  }

  async findPaymentsByReference(reference: string): Promise<GatewayPayment[]> {
    this.findByReferenceCalls++;
    if (this.unavailable || this.lookupUnavailable) throw new GatewayError('gateway unavailable');
    return this.paymentsFor(reference);
  }

  async refund(paymentId: string): Promise<void> {
    this.refundCalls++;
    if (this.unavailable || this.refundUnavailable) throw new GatewayError('gateway unavailable');
    const p = this.payments.get(paymentId);
    if (p) p.status = GatewayPaymentStatus.REFUNDED;
  }

  // --- control desde los tests ---

  /** La persona pagó. `amountCents` permite simular un monto distinto al pedido. */
  approve(paymentId: string, opts: { amountCents?: number } = {}): void {
    const p = this.mustGet(paymentId);
    p.status = GatewayPaymentStatus.APPROVED;
    if (opts.amountCents !== undefined) p.amountCents = opts.amountCents;
  }

  reject(paymentId: string): void {
    this.mustGet(paymentId).status = GatewayPaymentStatus.REJECTED;
  }

  payment(paymentId: string): GatewayPayment | undefined {
    const p = this.payments.get(paymentId);
    return p ? toPublic(p) : undefined;
  }

  paymentsFor(reference: string): GatewayPayment[] {
    return [...this.payments.values()].filter((p) => p.reference === reference).map(toPublic);
  }

  private mustGet(paymentId: string) {
    const p = this.payments.get(paymentId);
    if (!p) throw new Error(`Unknown payment ${paymentId}`);
    return p;
  }
}

function toPublic(p: GatewayPayment): GatewayPayment {
  return {
    paymentId: p.paymentId,
    reference: p.reference,
    amountCents: p.amountCents,
    status: p.status,
    checkoutUrl: p.checkoutUrl,
  };
}
