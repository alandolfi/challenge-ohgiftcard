# Checkout de entradas — núcleo de reserva, pago y emisión

Implementación del challenge "Flujo de compra de entradas": reserva de stock por sector, confirmación de pago (webhook firmado + re-consulta + reconciliador + expirador) y emisión vía outbox, con tests contra Postgres real. TypeScript + NestJS + PostgreSQL con `pg` directo (sin ORM).

- Diseño (flujo, estados, fallas, seguridad, escala, supuestos y limitaciones): [`docs/diseno.md`](docs/diseno.md)
- Decisiones (ADRs): [`docs/adr/README.md`](docs/adr/README.md)
- Plan completo y razonamiento: [`docs/plan.md`](docs/plan.md)

## Tests

Requisitos: Node.js LTS reciente y **Docker corriendo** (cada archivo de test levanta su propio Postgres 16 con Testcontainers).

```bash
npm install
npm test           # jest --runInBand, todas las suites contra Postgres real
npm run typecheck  # tsc --noEmit
```

La pasarela y el servicio QR son fakes configurables (`src/purchase/infrastructure/fakes/`; las alertas en `src/shared/infrastructure/alerts/`); el reloj es falso y los jobs se disparan a mano, así los tests son deterministas.

## Correr la app

```bash
docker compose up -d   # Postgres en localhost:5432 (usuario/clave/base: checkout)
docker compose exec -T postgres psql -U checkout -d checkout < migrations/001_init.sql
npm run build && npm start   # escucha en :3000 y arranca expirador, reconciliador y worker de outbox
```

**Las migraciones no se aplican solas:** `npm start` no ejecuta `migrations/001_init.sql` (la función `migrate()` de `src/shared/infrastructure/persistence/database.ts` solo la usan los tests). Sin el paso de `psql` la app arranca pero toda request falla por tablas inexistentes. Con `psql` local, equivalente: `psql postgres://checkout:checkout@localhost:5432/checkout -f migrations/001_init.sql`. La migración no es re-ejecutable (crea tablas sin `IF NOT EXISTS`).

No hay endpoints de catálogo: los eventos y sectores se cargan por SQL, por ejemplo:

```sql
INSERT INTO events (name) VALUES ('Recital') RETURNING id;
INSERT INTO sectors (event_id, name, price_cents, capacity, available)
VALUES ('<event-id>', 'Campo', 10000, 100, 100) RETURNING id;
```

Limitación de la demo: en `main.ts` la pasarela y el servicio QR también son los fakes en memoria. Se puede reservar e iniciar el pago, pero no hay forma por HTTP de "aprobar" un pago en la pasarela simulada; el ciclo completo de pago se ejercita en los tests.

## API HTTP

El usuario autenticado llega resuelto en `x-user-id` (supuesto: la autenticación vive aguas arriba). Errores de dominio: `{ code, message }`.

| Método y ruta | Headers | Body | Respuesta |
|---|---|---|---|
| `POST /purchases` | `x-user-id`, `Idempotency-Key` (8–64 `[A-Za-z0-9_-]`) | `{ "sectorId": uuid, "quantity": int ≥ 1 }` | `201 { purchaseId, status, quantity, amountCents, expiresAt }`. Misma key → misma compra |
| `GET /purchases/:id` | `x-user-id` | — | `200 { purchaseId, status, sectorId, quantity, amountCents, expiresAt, payment }`, con `payment = { paymentId, status, checkoutUrl }` o `null` si no se inició el pago. Pago mostrado: el ganador (el que pagó la compra, aunque luego se reembolse); si no hay, el más reciente. Lee de la base principal (read-your-writes): sirve para el polling tras el redirect |
| `POST /purchases/:id/payment` | `x-user-id` | — | `200 { purchaseId, status, paymentId, checkoutUrl, expiresAt }`. Idempotente: reintentos y otro dispositivo reciben el mismo pago |
| `POST /webhooks/payments` | `x-signature`: HMAC-SHA256 hex del body crudo con `PAYMENT_WEBHOOK_SECRET` | `{ "paymentId": string }` (el resto se ignora) | `200 { outcome }`. El estado y el monto se re-consultan a la pasarela |

Códigos: `400` body inválido, id de compra que no es UUID, `Idempotency-Key` inválida, `INVALID_REQUEST` (p. ej. `quantity` mayor al límite por cuenta) o webhook sin `paymentId` · `401` falta `x-user-id` o firma de webhook inválida (con alerta) · `404 NOT_FOUND` sector, compra ajena/inexistente o pago desconocido en el webhook · `409 SOLD_OUT`, `ACTIVE_PURCHASE_EXISTS` (incluye `activePurchaseId`), `PURCHASE_EXPIRED`, `PURCHASE_NOT_PAYABLE`, `PAYMENT_IN_PROGRESS` · `422 TICKET_LIMIT_EXCEEDED`, `IDEMPOTENCY_KEY_REUSED` · `503 PAYMENT_GATEWAY_UNAVAILABLE` (el cliente o la pasarela reintentan).

## Variables de entorno

Todas opcionales salvo `PAYMENT_WEBHOOK_SECRET` en producción. Los enteros inválidos o ≤ 0 hacen fallar el arranque.

| Variable | Default | Significado |
|---|---|---|
| `PORT` | `3000` | Puerto HTTP |
| `DATABASE_URL` | `postgres://checkout:checkout@localhost:5432/checkout` | Conexión a Postgres (pool de 20) |
| `PAYMENT_WEBHOOK_SECRET` | `dev-webhook-secret` (solo fuera de producción) | Secreto HMAC del webhook; vacío cuenta como ausente |
| `NODE_ENV` | — | Con `production`, la app no arranca sin `PAYMENT_WEBHOOK_SECRET` |
| `EXPIRER_INTERVAL_MS` | `15000` | Cada cuánto corre el expirador |
| `EXPIRER_BATCH_SIZE` | `100` | Compras por estado por corrida |
| `EXPIRER_GATEWAY_GRACE_MINUTES` | `5` | Gracia sobre `expires_at` si la pasarela no responde; luego expira igual |
| `RECONCILER_INTERVAL_MS` | `60000` | Cada cuánto corre el reconciliador |
| `RECONCILER_BATCH_SIZE` | `100` | Compras consultadas por corrida |
| `RECONCILER_WINDOW_HOURS` | `24` | Antigüedad máxima de las compras que mira (pagos más viejos sin webhook quedan fuera) |
| `OUTBOX_INTERVAL_MS` | `5000` | Cada cuánto corre el worker de outbox |
| `OUTBOX_BATCH_SIZE` | `50` | Mensajes por corrida |
| `OUTBOX_LEASE_SECONDS` | `120` | Lease de un mensaje tomado; debe superar el timeout de las llamadas al servicio QR y a la pasarela |
| `OUTBOX_BASE_BACKOFF_SECONDS` | `5` | Primer backoff (se duplica, jitter ±20 %) |
| `OUTBOX_MAX_BACKOFF_SECONDS` | `300` | Tope entre intentos |
| `ISSUANCE_DEADLINE_HOURS` | `6` | Plazo de reintento de la emisión |
| `REFUND_ALERT_AFTER_ATTEMPTS` | `5` | Al superarlo, alerta `REFUND_RETRYING` |

No configurables por entorno: TTL de reserva (10 min), retención máxima (15 min) y límite por cuenta (4) son columnas de `events`; el lease de creación de pago es una constante de 30 s (`PAYMENT_ATTEMPT_LEASE_MS`), por lo que el timeout de un adaptador real de pasarela debe ser menor.

## Mapa del repositorio

Hexagonal con un bounded context `purchase` (convenciones de carpetas y nombres estilo [coco](https://github.com/alandolfi/challenge-coco-capital)) y CQRS liviano (commands por `CommandBus`, queries por `QueryBus`):

```
src/
  main.ts, app.setup.ts          arranque (rawBody para la firma), ValidationPipe, filtro de excepciones
  shared/                        transversal; nunca importa de purchase/
    domain/                      Clock y AlertNotifier (puertos, clases abstractas),
                                 exceptions/ (Exception + NotFound, InvalidArgument, Conflict, Unprocessable, ServiceUnavailable)
    infrastructure/
      all-exceptions.filter.ts   tipo de excepción → status HTTP; body { code, message, ...details }
      SystemClock.ts             reloj real
      alerts/                    LogAlertNotifier (JSON en stderr) e InMemoryAlertNotifier (tests)
      persistence/               pool pg (token: la clase Pool), withTransaction, Queryable, migrate (usado por los tests)
  purchase/
    domain/                      Purchase.ts y Payment.ts (estados y transiciones), PurchaseAlert.ts (catálogo de alertas),
                                 puertos como clases abstractas (repositorios atómicos, UnitOfWork, PaymentGateway,
                                 TicketIssuer, PurchaseReadModel), exceptions/ (errores con code), value-objects/ (Money, TicketQuantity)
    application/                 una carpeta por caso de uso: <Accion>Command|Query.ts + <Accion>Handler.ts
      reserve-tickets/, start-payment/, handle-payment-webhook/,
      expire-reservations/, reconcile-payments/, process-outbox/, get-purchase-status/
      shared/                    ApplyPaymentResult (lógica única de pago), ApplyFoundPayments, Backoff, PurchaseJobsConfig
    infrastructure/
      purchase.module.ts         composición: { provide: Puerto, useClass/useFactory: Adaptador }
      purchase.controller.ts, payment-webhook.controller.ts   despachan por CommandBus / QueryBus
      dto/                       ReserveTicketsDto (class-validator)
      request-context.ts, webhook-signature.ts, PaymentWebhookConfig.ts
      persistence/               adaptadores pg (SQL explícito), PgUnitOfWork y PgPurchaseReadModel
      fakes/                     pasarela y servicio QR en memoria
      jobs/                      scheduler (setInterval) de expirador, reconciliador y outbox
migrations/001_init.sql          esquema con invariantes en la base (CHECK, índices únicos parciales)
test/                            e2e contra Postgres real; support/ con harness y helpers
```

## Mapa de tests (plan §11)

| # | Escenario | Test |
|---|---|---|
| 1 | 50 reservas concurrentes sobre stock 10 | `reserve-tickets.e2e` — "never oversells…" |
| 2 | Dos dispositivos (reserva e inicio de pago) | `reserve-tickets.e2e` — "single active purchase…"; `start-payment.e2e` — "single gateway payment…" |
| 3 | Webhook duplicado / concurrente | `payment-webhook.e2e` — "duplicate and concurrent webhooks…"; `reconcile-payments.e2e` — "reconciler and webhooks running concurrently…" |
| 4 | Monto pagado distinto | `payment-webhook.e2e` — "refunds a payment whose amount differs…" |
| 5 | Pago tardío | `payment-webhook.e2e` — "re-reserves a late payment…", "…when the stock is gone"; `reconcile-payments.e2e` — "applies a late approved payment…" |
| 6 | Webhook que nunca llega | `reconcile-payments.e2e` — "confirms an approved payment whose webhook never arrives…"; `expire-reservations.e2e` — "applies a payment found APPROVED…" |
| 7 | Evasión del límite por pago tardío | `payment-webhook.e2e` — "refunds a late payment that would let the account exceed…", "never lets a late payment and a concurrent new reservation…" |
| 8 | Emisión con timeouts hasta agotar el plazo | `process-outbox.e2e` — "test 8: timeouts until the 6 h deadline…" |

Además: `expire-reservations.e2e` (expirador, gracia, carreras con webhook), `expire-reservations.concurrency.e2e` (regresión del peor caso: consulta "pending" → webhook aplica → expirar no toca la compra), `process-outbox.e2e` (backoff, 4xx, reembolsos, huérfanos, leases), `start-payment.e2e` (timeout al crear, compra ajena), `purchases.http.e2e` (HTTP), `get-purchase-status.e2e` (`GET /purchases/:id`: read-your-writes tras cada command, pago mostrado, 404 a compra ajena/inexistente, 401, 400), `webhook-secret.test` y `database.e2e` (CHECK de stock).
