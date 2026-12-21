import { InvalidRequestError } from 'src/purchase/domain/exceptions/InvalidRequestError';

/** Monto en centavos enteros: nunca float (evita 0.1 + 0.2), nunca negativo. Una sola moneda. */
export class Money {
  private constructor(readonly cents: number) {}

  static ofCents(cents: number): Money {
    if (!Number.isSafeInteger(cents) || cents < 0) {
      throw new InvalidRequestError(`Monto inválido: ${cents}`);
    }
    return new Money(cents);
  }

  times(factor: number): Money {
    return Money.ofCents(this.cents * factor);
  }

  equals(other: Money): boolean {
    return this.cents === other.cents;
  }
}
