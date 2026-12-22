import {
  classifyIssuerHttpStatus,
  IssuanceFailureKind,
  IssuanceLookup,
  IssueTicketsRequest,
  TicketIssuer,
  TicketIssuerError,
} from 'src/purchase/domain/TicketIssuer';

/**
 * Respuesta simulada de una llamada a `issue`:
 *  - 'ok': emite.
 *  - 'timeout': no emite y la respuesta no llega (ambiguo para el cliente).
 *  - 'timeout-after-issue': emite, pero la respuesta se pierde (el caso que obliga a no reembolsar).
 *  - { status }: responde ese HTTP status sin emitir.
 */
export type IssuerResponse = 'ok' | 'timeout' | 'timeout-after-issue' | { status: number };

/**
 * Servicio QR simulado (S9). Idempotente por clave: emitir dos veces la misma clave deja una sola
 * emisión. Por defecto responde 'ok'; `respondWith` encola respuestas, `always` cambia el default.
 */
export class InMemoryTicketIssuer implements TicketIssuer {
  private readonly issued = new Set<string>();
  private script: IssuerResponse[] = [];
  private fallback: IssuerResponse = 'ok';
  private holds: Array<{ gate: Promise<void>; started: () => void; response?: IssuerResponse }> = [];

  /** Cómo responde la consulta por clave: 'auto' = según lo emitido; 'error' = la consulta falla. */
  lookup: IssuanceLookup | 'auto' | 'error' = 'auto';
  delayMs = 0;
  issueCalls = 0;
  lookupCalls = 0;
  readonly requests: IssueTicketsRequest[] = [];

  reset(): void {
    this.issued.clear();
    this.script = [];
    this.fallback = 'ok';
    this.holds = [];
    this.lookup = 'auto';
    this.delayMs = 0;
    this.issueCalls = this.lookupCalls = 0;
    this.requests.length = 0;
  }

  respondWith(...responses: IssuerResponse[]): void {
    this.script.push(...responses);
  }

  always(response: IssuerResponse): void {
    this.fallback = response;
  }

  /**
   * La próxima llamada queda colgada hasta `release()` (un servicio lento). `started` resuelve cuando
   * la llamada llegó. `response` es lo que responde al liberarse (default: la respuesta normal).
   */
  holdNext(response?: IssuerResponse): { started: Promise<void>; release: () => void } {
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const startedPromise = new Promise<void>((r) => (started = r));
    this.holds.push({ gate, started, response });
    return { started: startedPromise, release };
  }

  issuedKeys(): string[] {
    return [...this.issued];
  }

  async issue(request: IssueTicketsRequest): Promise<void> {
    this.issueCalls++;
    this.requests.push(request);
    const hold = this.holds.shift();
    let response: IssuerResponse | undefined;
    if (hold) {
      hold.started();
      await hold.gate;
      response = hold.response;
    }
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    response ??= this.script.shift() ?? this.fallback;

    if (response === 'ok') {
      this.issued.add(request.idempotencyKey);
      return;
    }
    if (response === 'timeout-after-issue') {
      this.issued.add(request.idempotencyKey);
      throw new TicketIssuerError(IssuanceFailureKind.AMBIGUOUS, 'ticket issuer timeout');
    }
    if (response === 'timeout') throw new TicketIssuerError(IssuanceFailureKind.AMBIGUOUS, 'ticket issuer timeout');
    throw new TicketIssuerError(classifyIssuerHttpStatus(response.status), `ticket issuer HTTP ${response.status}`, response.status);
  }

  async findByIdempotencyKey(idempotencyKey: string): Promise<IssuanceLookup> {
    this.lookupCalls++;
    if (this.lookup === 'error') throw new Error('ticket issuer lookup unavailable');
    if (this.lookup !== 'auto') return this.lookup;
    return this.issued.has(idempotencyKey) ? IssuanceLookup.ISSUED : IssuanceLookup.NOT_ISSUED;
  }
}
