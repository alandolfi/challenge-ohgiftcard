# Documento de diseño — Flujo de compra de entradas

> Detalle del razonamiento en [`plan.md`](plan.md); decisiones con alternativas en [`adr/`](adr/README.md). Este documento describe lo **implementado**; donde el código difiere del plan, se aclara.

## 1. Resumen

Entradas con stock limitado por sector, bots e incentivo para conseguirlas sin pagar. Restricciones: (1) nunca vender más que el stock, (2) nunca cobrar sin entradas emitidas o dinero devuelto, (3) tráfico ×50 durante 15 min, (4) una persona en dos dispositivos a la vez.

Idea central: **las garantías las da Postgres, no el código**. El stock es un contador por sector que se descuenta con un `UPDATE` condicional ([ADR 0001](adr/0001-control-de-stock.md)); cada cambio de estado es `UPDATE … WHERE status = <esperado>`; índices únicos parciales impiden dos compras activas por cuenta y dos pagos ganadores por compra. El pago se confirma solo por re-consulta a la pasarela (webhook firmado, reconciliador o expirador, [ADR 0002](adr/0002-confirmacion-de-pago.md)), y los efectos externos (emitir, reembolsar) salen por un outbox transaccional ([ADR 0004](adr/0004-falla-de-emision.md)). Ninguna transacción queda abierta durante una llamada externa. Arquitectura hexagonal con puertos atómicos y `pg` sin ORM ([ADR 0005](adr/0005-sql-directo-con-pg.md)); commands despachados por `@nestjs/cqrs` ([ADR 0006](adr/0006-cqrs-liviano.md)).

## 2. Flujo de compra

```mermaid
sequenceDiagram
  participant U as Persona (front)
  participant API
  participant DB as Postgres
  participant PG as Pasarela
  participant J as Jobs (expirador / reconciliador / outbox)
  participant QR as Servicio QR
  U->>API: POST /purchases (x-user-id, Idempotency-Key)
  API->>DB: chequeo previo sin lock, luego TX: INSERT RESERVED + límite + UPDATE available>=n
  U->>API: POST /purchases/:id/payment
  API->>DB: RESERVED→PAYMENT_PENDING (claim + lease 30 s)
  API->>PG: createPayment(monto del servidor, reference=purchaseId)
  API->>DB: payments CREATED
  U->>PG: paga (redirect de vuelta: no confirma nada)
  PG->>API: POST /webhooks/payments (x-signature HMAC)
  API->>PG: getPayment(id) — re-consulta
  API->>DB: TX: inbox + PAID + payment APPROVED + outbox ISSUE_TICKETS
  J->>PG: findByReference (si el webhook no llega o la ventana vence)
  J->>DB: TX: aplica el pago (misma función que el webhook) o EXPIRED + libera stock
  J->>DB: claim outbox (SKIP LOCKED + lease_token)
  J->>QR: issue(idempotencyKey=purchaseId)
  J->>DB: PAID→ISSUED
```

1. **Reserva** (`ReserveTickets`): la `Idempotency-Key` repetida devuelve la misma compra (otro payload → 422). Si `available < n` responde sold-out sin abrir transacción. En la transacción: lock por cuenta+evento, `INSERT … ON CONFLICT DO NOTHING`, validación del límite por cuenta y, **al final**, el descuento de stock. TTL 10 min (por evento).
2. **Inicio de pago** (`StartPayment`, idempotente): el claim `RESERVED → PAYMENT_PENDING` extiende `expires_at` hasta como máximo `created_at + 15 min` ([ADR 0003](adr/0003-pago-tardio-y-retencion.md)). Un lease (`payment_attempt_until`, 30 s) asegura un solo intento de creación a la vez; el otro dispositivo recibe el mismo pago o `409 PAYMENT_IN_PROGRESS`. Si la creación hizo timeout, el reintento **busca por referencia antes de crear**.
3. **Confirmación**: webhook, reconciliador y expirador comparten una única función (`application/shared/ApplyPaymentResult.ts`) que bloquea la fila de la compra y decide: `PAID`, pago tardío (re-reserva o reembolso), pago extra o monto inválido (reembolso).
4. **Emisión**: worker de outbox con reintentos y backoff; `PAID → ISSUED`.

## 3. Estados

**Compra** (`purchases.status`, transiciones en `src/purchase/domain/Purchase.ts`):

```
RESERVED ──StartPayment──▶ PAYMENT_PENDING ──pago aprobado──▶ PAID ──emisión OK──▶ ISSUED
RESERVED ──pago aprobado (sin claim)────────────────────────▶ PAID
RESERVED / PAYMENT_PENDING ──expirador (pasarela: no pagó)──▶ EXPIRED   (libera stock)
EXPIRED ──pago tardío con stock y límite───────────────────▶ PAID      (re-reserva)
PAID ──plazo de emisión agotado + no-emisión confirmada────▶ REFUND_PENDING (libera stock)
REFUND_PENDING ──reembolso del pago ganador OK─────────────▶ REFUNDED
```

**Pago** (`payments.status`, fuente de verdad del dinero, `src/purchase/domain/Payment.ts`):

```
CREATED ──aprobado y gana──▶ APPROVED ──no-emisión confirmada──▶ REFUND_PENDING ──▶ REFUNDED
CREATED ──rechazado──▶ REJECTED ──(luego aprobado)──▶ APPROVED | REFUND_PENDING
CREATED / REJECTED ──aprobado sin poder ganar (extra, tardío sin stock/límite, monto inválido)──▶ REFUND_PENDING
```

Disparadores: requests (reserva, inicio de pago), webhook, expirador, reconciliador y worker de outbox. Un pago rechazado no cambia la compra (se puede reintentar dentro de la ventana); no existe `CANCELLED`. Los reembolsos de pagos extra o tardíos cambian solo el pago; la compra pasa a `REFUND_PENDING` únicamente cuando se devuelve el pago ganador (`payments.won`).

## 4. Manejo de fallas

| Falla | Qué pasa |
|---|---|
| Webhook duplicado o concurrente | Lock de la compra + transición condicional + `outbox.dedupe_key`: una transición, una emisión |
| Webhook que nunca llega | Reconciliador: consulta por referencia solo compras con pago iniciado (`PAYMENT_PENDING`/`EXPIRED`, últimas 24 h, lotes rotativos por `last_reconciled_at`) |
| Webhook de un pago desconocido | 404 (la pasarela reintenta); pasarela caída al re-consultar → 503 |
| Pago aprobado al vencer la ventana | El expirador consulta la pasarela **antes** de liberar stock; si el webhook se aplica entre la consulta y la expiración, el expirador re-lee con lock y no toca la compra (test de regresión `expire-reservations.concurrency`) |
| Pasarela caída al expirar | Gracia de 5 min (`EXPIRER_GATEWAY_GRACE_MINUTES`) y expira igual; un pago posterior es pago tardío |
| Timeout al crear el pago | La compra queda `PAYMENT_PENDING`; reintento y reconciliador buscan por referencia antes de crear otro |
| Pago tardío sobre `EXPIRED` | Re-reserva si hay stock y límite; si no, reembolso de ese pago |
| Dos pagos aprobados | Índice único parcial: gana el primero aprobado; el otro va directo a `REFUND_PENDING` |
| Pago aprobado con referencia inexistente | Se registra huérfano (`purchase_id NULL`), se reembolsa y alerta `PAYMENT_MISMATCH` |
| Servicio QR lento / 5xx / 408 / 429 / timeout | Backoff exponencial ±20 %, tope 5 min, durante 6 h; luego consulta por clave: emitida → `ISSUED`; no emitida → reembolso + stock; desconocido → `ISSUANCE_NEEDS_REVIEW` (nunca se reembolsa algo ambiguo) |
| Servicio QR 4xx permanente | Mensaje `FAILED` + alerta crítica; la compra queda `PAID` |
| Reembolso que falla | Reintenta para siempre; alerta `REFUND_RETRYING` al superar 5 intentos |
| Caída del proceso | Estado + outbox en la misma transacción; lease con `lease_token`: el resultado tardío de un worker cuyo lease venció se descarta |

**Calibración de timeouts (a respetar al conectar adaptadores reales):**
- El timeout del adaptador de la pasarela debe ser **menor que el lease de creación de pago (30 s)**; si no, otro intento podría crear un segundo pago mientras el primero sigue en vuelo (quedaría cubierto por el reembolso de pagos extra, pero se cobraría dos veces temporalmente).
- El lease del outbox (`OUTBOX_LEASE_SECONDS`, 120 s) debe **superar el timeout de cada llamada al servicio QR y a la pasarela**; si no, otro worker reclama el mensaje en paralelo. El worker renueva el lease de cada mensaje (con su `lease_token`) justo antes de cada llamada externa, así que el lease cubre **una** llamada y no el batch entero: un batch lento ya no deja vencer el lease de los últimos mensajes antes de llamar por ellos (si el token ya no es propio, el mensaje se descarta sin llamar).

## 5. Seguridad y abuso

| Riesgo | Mitigación implementada | Documentada (no implementada) |
|---|---|---|
| Bots / reventa | Límite por cuenta y evento (4, por evento), revalidado en el pago tardío; una compra activa por cuenta | Rate limit por cuenta/IP, captcha, sala de espera con tokens, antigüedad de cuenta |
| Acaparar stock sin pagar | TTL 10 min, retención máxima 15 min, una compra activa | Tope de reservas expiradas por cuenta |
| Evadir el límite con pagos tardíos | Re-reserva solo si el límite se sigue cumpliendo, serializada con lock por cuenta | — |
| Doble click / reintentos de red | `Idempotency-Key` (8–64 `[A-Za-z0-9_-]`) por usuario; otro payload → 422 | — |
| Dos dispositivos | Índice parcial de compra activa + `StartPayment` idempotente con lease + reembolso del extra | — |
| Webhook falsificado | HMAC-SHA256 del body crudo, comparación en tiempo constante, alerta `WEBHOOK_INVALID_SIGNATURE`; del payload solo se usa el id y se re-consulta; sin `PAYMENT_WEBHOOK_SECRET` no arranca en producción | Rotación de secreto |
| Manipulación de monto | Monto calculado por el servidor; el aprobado se compara con la compra → reembolso + alerta crítica | — |
| Entradas sin pagar | Solo un pago re-consultado y aprobado mueve a `PAID`; el redirect no confirma | — |
| Ver o pagar compras ajenas | `StartPayment` responde 404 si la compra no es de la cuenta | — |

Nota: una cantidad mayor al límite por cuenta en un solo pedido devuelve **400 `INVALID_REQUEST`** (lo valida `TicketQuantity`); superar el límite sumando compras previas devuelve **422 `TICKET_LIMIT_EXCEEDED`**.

## 6. Cómo escala (×50 durante 15 min)

- **Fila caliente del sector:** el descuento es el último paso de una transacción corta; el lock dura un round-trip. El cuello real son las conexiones: pool acotado (20 por instancia) detrás de PgBouncer. Partir el contador en buckets queda como evolución si una medición lo justifica.
- **Sold-out barato:** el chequeo previo sin lock evita transacción e `INSERT` en el caso dominante del pico; la `Idempotency-Key` repetida se responde antes de tocar el sector.
- **Sala de espera / fila virtual** con tokens de admisión delante del checkout: deja entrar al ritmo que la base soporta (documentado).
- **Lecturas:** la disponibilidad del catálogo puede ir a réplica o caché; el estado de la compra (`GET /purchases/:id`, query `GetPurchaseStatus`) se lee de la principal (read-your-writes).
- **API stateless**, escalado horizontal; jobs en varias instancias sin riesgo (transiciones condicionales, `SKIP LOCKED`).
- **Emisión asíncrona:** el servicio QR lento no frena la confirmación de pagos.
- **Pasarela:** el reconciliador solo consulta compras con pago iniciado y en lotes, para no chocar con su rate limit. Circuit breaker hacia pasarela y servicio QR, y pausa de venta por evento, quedan documentados.

## 7. Supuestos, diferencias con el plan y limitaciones

**Supuestos** (plan §13): la autenticación existe y el usuario llega resuelto (`x-user-id`); la pasarela firma webhooks con HMAC, su refund es idempotente, acepta vencimiento al crear y la referencia no es única; el servicio QR acepta clave de idempotencia, permite consultar por ella y distingue errores transitorios de permanentes; entradas generales (sin asientos), una moneda, montos en centavos; una compra es de un solo sector.

**Diferencias del código respecto del plan:**
- Columnas agregadas: `purchases.payment_attempt_until`, `payment_started_at`, `last_reconciled_at`; `payments.won`, `checkout_url`; `outbox.lease_token`; `purchase_id` nullable en `payments` y `outbox` (pagos huérfanos).
- El expirador saltea compras con lease de creación de pago activo; un error de la consulta por clave al agotar el plazo cuenta como desconocido (revisión manual); antes de esa consulta se hace un último intento de emisión.
- Las migraciones no se aplican al arrancar (ver README).
- La pasarela y el servicio QR son fakes en memoria también en `main.ts`.

**Limitaciones conocidas:**
1. Pagos aprobados hace **más de 24 h** sin webhook quedan fuera del reconciliador (`RECONCILER_WINDOW_HOURS`); dependen del webhook tardío y la política de pago tardío los resuelve.
2. Riesgo residual: si un worker muere en silencio entre el claim y el registro, el mensaje se reclama al vencer el lease pero **no incrementa `attempts`**, así que un reembolso que tumba al worker no llegaría a la alerta `REFUND_RETRYING`.
3. Emisión ambigua sin endpoint de consulta → todo plazo agotado termina en revisión manual.
4. Acaparamiento en loop (re-reservar cada 10 min) y multi-cuenta: dependen de controles documentados, no implementados.
5. Reembolso que nunca se completa: alerta crítica e intervención manual.
6. Fila caliente no medida bajo carga real; indirección de `@nestjs/cqrs` asumida ([ADR 0006](adr/0006-cqrs-liviano.md)).
7. **Emisión que supera el lease del outbox:** el lease se renueva antes de cada llamada, así que el riesgo queda acotado a una sola llamada lenta, no a la suma del batch. Aun así, si una llamada al servicio QR dura más que `OUTBOX_LEASE_SECONDS`, otro worker puede llegar al plazo, recibir `NOT_ISSUED` en la consulta y reembolsar mientras la primera llamada termina emitiendo: entradas emitidas **y** dinero devuelto. Mitigación por contrato: los adaptadores HTTP reales deben cortar la llamada (AbortController) estrictamente antes del lease. Evolución: que la consulta final espere un lease completo desde el último claim, o que el servicio QR permita anular por clave de idempotencia.
8. El jitter se aplica antes del tope de 5 min, así que los reintentos que llegan al tope no tienen jitter y pueden sincronizarse.
9. Si la transacción de un mensaje falla, se aborta el resto del batch; los mensajes ya reclamados esperan a que venza su lease (sin corrupción, solo demora).
