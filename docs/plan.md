# Plan de solución — Challenge "Flujo de compra de entradas"

> Documento autocontenido para revisar y desafiar el plan antes de implementarlo.
> Estado: plan cerrado, implementación pausada (solo scaffold hecho).

---

## 1. Contexto del challenge (resumen fiel)

Una plataforma vende entradas para eventos. Cada evento tiene stock limitado **por sector**. Al abrir la venta de un evento popular, miles de personas compran en los mismos minutos. Hay incentivo para automatizar compras (bots/reventa) y para conseguir entradas sin pagarlas. Para comprar hace falta cuenta.

**Objetivo:** diseñar e implementar el flujo de compra: elegir entradas, reservarlas mientras la persona paga y emitirlas cuando el pago se confirma.

**Lo que ya existe:**
- Servicio de eventos propio (catálogo + stock por sector en PostgreSQL). Se puede cambiar su modelo de datos.
- Pasarela de pagos externa: crea un pago con monto + referencia propia, consulta por id o por referencia, y devuelve (refund). Confirma por **webhook** a un endpoint público y redirige a la persona al sitio al terminar. **El webhook puede llegar tarde, duplicado o no llegar nunca.**
- Servicio de emisión de entradas (QR) de otro equipo, con su propia DB y API REST que **a veces responde lento o con errores**.

**Restricciones:**
1. Nunca se venden más entradas que el stock de un sector.
2. Nunca se cobra a alguien sin que termine con sus entradas emitidas o con la devolución del dinero.
3. Al abrir la venta de un evento popular, el tráfico se multiplica ×50 durante 15 minutos.
4. Una misma persona puede intentar comprar desde dos dispositivos a la vez.

**Entregables:**
- Documento de diseño (2–3 páginas): flujo, estados, manejo de fallas, seguridad/abuso, escalabilidad.
- Registro de decisiones (≥3), con alternativas, elegida y por qué se descartaron las otras.
- Implementación del núcleo: reserva de stock + confirmación de pago (webhook incluido), con tests de los casos de falla/abuso más riesgosos. Sin frontend ni infra real; pasarela y emisión pueden simularse.
- Tiempo sugerido: hasta 4 h. "Preferimos una solución acotada y bien razonada a una completa y sin justificar." Explicitar supuestos.

---

## 2. Stack y arquitectura

| Tema | Decisión |
|---|---|
| Lenguaje / framework | TypeScript + NestJS |
| Base de datos | PostgreSQL, acceso con `pg` directo (sin ORM) |
| Arquitectura | Hexagonal: `domain` / `application` (ports, commands, queries) / `infrastructure` (http, persistence, fakes, jobs) |
| Lectura vs escritura | CQRS liviano con `@nestjs/cqrs` (CommandBus/QueryBus), **misma base** |
| Tests | Postgres real vía Testcontainers; pasarela y servicio QR simulados (fakes configurables) |

### Por qué `pg` sin ORM
Las garantías críticas las da la base, no el código: `UPDATE ... WHERE available >= n`, `UPDATE ... WHERE status = <esperado>`, `ON CONFLICT DO NOTHING`, índices únicos parciales, `FOR UPDATE SKIP LOCKED`. Con SQL explícito se ve la garantía. Riesgo principal de un ORM: el camino fácil (`find` → modificar → `save`) produce sobreventa. Un ORM podría hacerlo bien (QueryBuilder/`updateMany`), pero los casos avanzados igual requieren SQL crudo.

### Hexagonal con puertos atómicos
Los puertos exponen operaciones atómicas, nunca "leer → modificar → guardar":
```ts
SectorRepository.tryReserve(sectorId, qty): Promise<boolean>   // UPDATE condicional
PurchaseRepository.transition(id, from, to): Promise<boolean>  // UPDATE ... WHERE status = from
```
`UnitOfWork.run(fn)` agrupa operaciones multi-tabla en una transacción (ej.: `RESERVED→PAID` + encolar emisión en outbox), sin que el caso de uso conozca Postgres.

### CQRS liviano
- **Commands** (escritura): pasan por dominio + UnitOfWork + puertos atómicos.
- **Queries** (lectura): SELECT directo a DTO, con su propio puerto de lectura.
- Estado de la compra se lee de la **base principal** (read-your-writes). Disponibilidad de catálogo podría ir a réplica/caché (solo documentado).
- CQRS completo (modelo de lectura por eventos) descartado: consistencia eventual + infraestructura que no aporta al núcleo.

### Estructura
```
src/checkout/
  domain/            purchase.ts (estados + transiciones), errors.ts, value-objects/
  application/
    ports/           repositorios atómicos, UnitOfWork, PaymentGateway, TicketIssuer, Clock, AlertNotifier
    commands/        ReserveTickets, StartPayment, HandlePaymentWebhook,
                     ExpireReservations, ReconcilePayments, ProcessOutbox
    queries/         GetPurchaseStatus, GetEventAvailability (+ puertos de lectura)
  infrastructure/
    http/            controllers → commandBus / queryBus
    persistence/     adaptadores pg
    fakes/           pasarela y servicio QR simulados
    jobs/            disparan expiración, reconciliación y outbox
src/shared/db/       pool, withTransaction, migraciones
migrations/          SQL
```

### Validación
- **Borde HTTP (DTO):** forma, tipos y formato (UUIDs) con `class-validator` + `ValidationPipe`.
- **Dominio (value objects):** `Money` (centavos enteros, no negativo, `equals`), `TicketQuantity` (1..límite), `IdempotencyKey` (largo/charset acotado). IDs no se envuelven en VOs.

---

## 3. Modelo de datos

```sql
events    (id, name, max_tickets_per_account DEFAULT 4, reservation_ttl_minutes DEFAULT 10)
sectors   (id, event_id, name, price_cents, capacity,
           available CHECK (available >= 0 AND available <= capacity))
purchases (id, user_id, event_id, sector_id, quantity, amount_cents, status,
           payment_id UNIQUE, idempotency_key, expires_at, created_at, updated_at,
           UNIQUE (user_id, idempotency_key))
  -- una sola reserva activa por cuenta y evento:
  UNIQUE INDEX (user_id, event_id) WHERE status = 'RESERVED'
payment_inbox (payment_id, payment_status, source, received_at,
               PRIMARY KEY (payment_id, payment_status))      -- dedupe + auditoría
outbox    (id, type ISSUE_TICKETS|REFUND_PAYMENT, purchase_id, payment_id,
           dedupe_key UNIQUE, status PENDING|DONE|FAILED, attempts,
           next_attempt_at, locked_until, last_error)
```

Stock modelado como **contador por sector** (entradas generales, sin asientos numerados).

---

## 4. Flujo

1. `POST /purchases` `{sectorId, quantity}` + header `Idempotency-Key` + usuario autenticado.
   En una transacción:
   - inserta la compra `RESERVED` con `ON CONFLICT DO NOTHING` (si choca por idempotency key → devuelve la existente; si choca por reserva activa → error);
   - valida límite por cuenta (reservadas + pagas + emitidas + nueva ≤ límite del evento);
   - **último paso** `UPDATE sectors SET available = available - n WHERE id = ? AND available >= n` (minimiza el tiempo que se tiene el lock de la fila caliente). Si no afecta filas → sin stock → rollback.
2. `POST /purchases/:id/payment`: valida dueño, estado `RESERVED` y no vencida; crea pago en la pasarela con **monto calculado por el servidor** y `reference = purchaseId`; devuelve URL de pago.
3. La persona paga; la pasarela redirige al sitio. **El redirect nunca confirma**; el front hace polling de `GET /purchases/:id`.
4. `POST /webhooks/payments`:
   1. verifica firma HMAC (inválida → 401 + alerta);
   2. **re-consulta el pago a la pasarela por id** (no confía en el payload);
   3. registra en `payment_inbox` (dedupe);
   4. aplica el resultado (lógica compartida con el reconciliador, ver §6).
5. Worker de outbox: `ISSUE_TICKETS` → llama al servicio QR con `idempotencyKey = purchaseId` → `PAID→ISSUED`.

---

## 5. Estados de la compra

```
RESERVED ──pago aprobado──────────────▶ PAID ──emisión OK──▶ ISSUED
RESERVED ──pago rechazado─────────────▶ CANCELLED            (libera stock)
RESERVED ──TTL vencido────────────────▶ EXPIRED              (libera stock)
RESERVED ──monto/referencia inválidos─▶ REFUND_PENDING       (libera stock)
EXPIRED  ──pago tardío + hay stock────▶ PAID                 (re-reserva)
EXPIRED  ──pago tardío sin stock──────▶ REFUND_PENDING
PAID     ──emisión falla definitiva───▶ REFUND_PENDING       (libera stock)
REFUND_PENDING ──reembolso OK─────────▶ REFUNDED
```
El dominio define las transiciones válidas; cada transición se aplica con `UPDATE ... WHERE status = <from>`, así webhook, reconciliador, expirador y worker pueden correr en paralelo sin aplicar dos veces el mismo cambio.

---

## 6. Manejo de fallas

| Falla | Mecanismo |
|---|---|
| Webhook duplicado / concurrente | Transición condicional + `payment_inbox` + `outbox.dedupe_key` → una transición, una emisión |
| Webhook falso | Firma HMAC + re-consulta a la pasarela |
| Webhook nunca llega | **Reconciliador**: busca compras `RESERVED`/`EXPIRED` recientes y consulta la pasarela por referencia |
| Webhook tarde (reserva vencida) | Re-reservar si hay stock; si no, reembolso |
| Monto pagado ≠ monto de la compra | Reembolso + alerta crítica |
| Segundo pago para la misma compra (dos dispositivos) | La compra queda con el primer `payment_id`; el pago extra se reembolsa |
| Servicio QR lento/errores | Outbox + reintentos con backoff exponencial y jitter ±20%: inmediato, 10 s, 30 s, 1 min, 2 min (≈3–4 min de tolerancia). Sin `sleep`: se reprograma `next_attempt_at` |
| Servicio QR error permanente (4xx) | Reembolso inmediato, sin reintentar |
| Emisión agotó reintentos | `PAID→REFUND_PENDING` + liberar stock + encolar reembolso + alerta |
| Reembolso falla | Reintenta indefinidamente con backoff + alerta crítica |
| Caída del proceso a mitad | Cambio de estado y outbox en la misma transacción; worker toma mensajes con lease (`FOR UPDATE SKIP LOCKED` + `locked_until`) |

Los jobs (expirador, reconciliador, outbox) son commands invocables; en tests se disparan manualmente (deterministas), en producción los dispara un scheduler.

---

## 7. Seguridad y abuso

| Riesgo | Mitigación |
|---|---|
| Bots / reventa | Límite de entradas por cuenta y evento (4, configurable); una reserva activa por cuenta. Documentado: rate limit por cuenta/IP, captcha, sala de espera con tokens de admisión, antigüedad/verificación de cuenta |
| Acaparar stock sin pagar | TTL (10 min, configurable por evento) + una reserva activa por cuenta + límite |
| Doble click / reintentos de red | `Idempotency-Key` por usuario |
| Dos dispositivos | Índice único parcial + reembolso de pagos duplicados |
| Webhook falsificado | Firma HMAC + re-consulta a la pasarela |
| Manipulación de monto | El monto lo calcula el servidor; se valida contra el pago real |
| Obtener entradas sin pagar | Solo el pago re-consultado y aprobado mueve a `PAID`; el redirect no confirma nada |

---

## 8. Escalabilidad (×50 durante 15 min) — solo documentado

- El cuello de botella es la **fila del sector** (contador caliente). Mitigaciones: transacciones cortas con el `UPDATE` atómico al final; si no alcanza, **partir el stock en buckets** (N filas por sector) o pre-asignar stock a la sala de espera.
- **Sala de espera / fila virtual** con tokens de admisión: deja entrar al checkout a un ritmo que la base soporta.
- La mayor parte del tráfico es lectura de disponibilidad → caché / réplica (habilitado por CQRS).
- API stateless, escalado horizontal; pool de conexiones acotado (PgBouncer).
- Emisión asíncrona: el servicio QR lento no frena la confirmación de pagos.
- Evolución: CQRS completo, circuit breaker hacia el servicio QR, TTL más corto en eventos populares.

---

## 9. Alertas y monitoreo

Puerto `AlertNotifier` (adaptador: log JSON; fake en tests; en prod PagerDuty/Slack):

| Alerta | Severidad | Disparo |
|---|---|---|
| `REFUND_RETRYING` | crítica | Reembolso supera 5 intentos |
| `ISSUANCE_EXHAUSTED` | warning | Emisión agotó reintentos y se reembolsó |
| `PAYMENT_MISMATCH` | crítica | Monto/referencia del pago no coinciden |
| `WEBHOOK_INVALID_SIGNATURE` | warning | Firma inválida |

Documentado (no código): monitor de la invariante "cobrado sin entradas ni devolución" (compras en `PAID`/`REFUND_PENDING` hace más de 15 min > 0 → crítica); antigüedad del outbox; % de pagos detectados por el reconciliador y no por webhook; tasa de error del servicio QR.

---

## 10. Tests (contra Postgres real)

| # | Escenario | Esperado |
|---|---|---|
| 1 | 50 reservas concurrentes sobre stock 10 | Exactamente 10 exitosas, `available = 0` |
| 2 | Mismo usuario, 2 dispositivos en paralelo | 1 sola reserva activa |
| 3 | Mismo `Idempotency-Key` repetido | Misma compra, stock descontado una vez |
| 4 | Superar el límite por cuenta | Rechazo, stock intacto |
| 5 | Webhook duplicado / concurrente | 1 transición, 1 mensaje de emisión |
| 6 | Webhook con firma inválida o pago inexistente | Rechazo, sin cambio de estado |
| 7 | Monto pagado distinto | Reembolso + alerta |
| 8 | Pago tardío sobre reserva vencida | Re-reserva si hay stock; si no, reembolso |
| 9 | Webhook que nunca llega | Reconciliador confirma |
| 10 | Servicio QR con errores | Reintenta hasta emitir; si se agota, reembolso + stock liberado + alerta |
| 11 | Segundo pago para la misma compra | Se reembolsa el extra |

---

## 11. Registro de decisiones previstas (ADRs)

1. SQL directo con `pg` vs ORM (TypeORM / Prisma / Kysely).
2. Arquitectura hexagonal con puertos atómicos.
3. CQRS liviano con `@nestjs/cqrs` vs sin bus vs CQRS completo.
4. Control de stock: contador atómico condicional vs `SELECT FOR UPDATE` vs filas por asiento con `SKIP LOCKED` vs Redis.
5. Confirmación de pago: webhook + reconciliación vs solo webhook vs confiar en el redirect.
6. Emisión asíncrona con outbox + backoff vs llamada síncrona en el webhook.

---

## 12. Supuestos

- La autenticación existe; el `userId` llega resuelto (en la simulación, por header).
- La pasarela firma los webhooks con HMAC y su refund es idempotente.
- La referencia propia **no** es única en la pasarela (puede haber más de un pago por compra).
- El servicio QR acepta una clave de idempotencia y distingue errores transitorios (5xx/timeout) de permanentes (4xx).
- Entradas generales por sector, sin asientos numerados; una sola moneda.
- Montos en centavos enteros.

---

## 13. Decisiones de producto tomadas

| Tema | Valor |
|---|---|
| TTL de reserva | 10 min por defecto, configurable por evento |
| Pago tardío | Re-reservar si hay stock; si no, reembolsar |
| Falla persistente de emisión | 5 intentos con backoff y después reembolso |
| Límite por cuenta | 4 entradas por evento, configurable por evento |

---

## 14. Riesgos conocidos / preguntas abiertas para desafiar

1. **Emisión con timeout ambiguo + reembolso:** si el servicio QR emitió pero respondió con timeout en todos los intentos, podríamos reembolsar con entradas ya emitidas. Mitigación supuesta: idempotency key + (ideal) endpoint de anulación en el servicio QR — no está en el enunciado.
2. **Carrera expirador vs pago a último segundo:** se resuelve con la política de pago tardío, pero puede generar reembolsos si el stock se agotó en ese intervalo. ¿Conviene un período de gracia antes de liberar stock?
3. **Fila caliente del sector** bajo ×50: ¿alcanza el `UPDATE` atómico o hay que partir en buckets desde el inicio?
4. **Límite por cuenta** se evade con múltiples cuentas: depende de controles fuera del alcance (verificación de identidad).
5. **`@nestjs/cqrs`** agrega indirección en un repo chico: ¿vale el costo de legibilidad?
6. **Reembolso que nunca logra completarse:** queda en alerta crítica e intervención manual.
7. **Pagos aprobados que llegan días después** (fuera de la ventana del reconciliador): dependen del webhook tardío.

---

## 15. Orden de implementación

| Tarea | Contenido | Estado |
|---|---|---|
| T1 | Scaffold: TS + pg + migración + harness Testcontainers | ✅ hecho |
| T2 | Reserva: value objects, command + `@nestjs/cqrs`, TTL por evento, tests 1–4 | pausada |
| T3 | Expiración libera stock | pendiente |
| T4 | StartPayment + webhook + pago tardío, tests 5–8 y 11 | pendiente |
| T5 | Reconciliador, test 9 | pendiente |
| T6 | Outbox + emisión + reembolso + alertas, test 10 | pendiente |
| T7 | ADRs | pendiente |
| T8 | Documento de diseño + README con supuestos | pendiente |
