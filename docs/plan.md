# Plan de solución — Challenge "Flujo de compra de entradas"

> Documento autocontenido para revisar el plan antes de implementarlo.
> Estado: plan ajustado tras revisión; implementación pausada (solo scaffold hecho).
> Versión vigente: v2.1. Historial de cambios en §16.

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
Las garantías críticas las da la base, no el código: `UPDATE ... WHERE available >= n`, `UPDATE ... WHERE status = <esperado>`, `ON CONFLICT DO NOTHING`, índices únicos parciales, `FOR UPDATE SKIP LOCKED`. Con SQL explícito se ve la garantía. Riesgo principal de un ORM: el camino fácil (`find` → modificar → `save`) produce sobreventa.

### Hexagonal con puertos atómicos
Los puertos exponen operaciones atómicas, nunca "leer → modificar → guardar":
```ts
SectorRepository.tryReserve(sectorId, qty): Promise<boolean>   // UPDATE condicional
PurchaseRepository.transition(id, from, to): Promise<boolean>  // UPDATE ... WHERE status = from
```
`UnitOfWork.run(fn)` agrupa operaciones multi-tabla en una transacción.

**Regla:** ninguna transacción queda abierta durante una llamada a la pasarela o al servicio QR. Las llamadas externas van antes o después de la transacción, nunca adentro.

### CQRS liviano
Qué aporta (y qué no):
- **Legibilidad:** todo lo que puede cambiar el estado está enumerado en `commands/`; cada command es una unidad con sus invariantes.
- **Caminos distintos a propósito:** la escritura pasa por dominio + UnitOfWork + puertos atómicos; la lectura va directo de SELECT a DTO y no paga ese costo.
- **Habilita la escalabilidad de lectura:** la disponibilidad puede ir a réplica/caché sin tocar la escritura (tráfico dominante en el ×50).
- **No da garantías de consistencia:** esas las da la base (ver arriba).
- **Costo asumido:** hoy hay pocos commands y dos queries; el bus agrega indirección (el handler se encuentra por convención). Se acepta por ser lo idiomático en NestJS.

Estado de la compra se lee de la **base principal** (read-your-writes). CQRS completo (modelo de lectura por eventos) descartado: consistencia eventual + infraestructura que no aporta al núcleo.

### Estructura
```
src/purchase/
  domain/            Purchase.ts, Payment.ts (estados + transiciones), exceptions/,
                     value-objects/ (Money, TicketQuantity),
                     puertos (clases abstractas): repositorios atómicos, UnitOfWork, PaymentGateway, TicketIssuer, PurchaseReadModel
  application/       una carpeta por caso de uso (<Accion>Command/Query + <Accion>Handler):
                     reserve-tickets, start-payment, handle-payment-webhook,
                     expire-reservations, reconcile-payments, process-outbox, get-purchase-status;
                     shared/ (ApplyPaymentResult, ApplyFoundPayments, Backoff, PurchaseJobsConfig)
  infrastructure/    purchase.module.ts, controllers → commandBus / queryBus, dto/,
                     persistence/ (adaptadores pg), fakes/ (pasarela y servicio QR simulados),
                     jobs/ (disparan expiración, reconciliación y outbox)
src/shared/          domain/ (Clock, AlertNotifier, exceptions/), infrastructure/ (all-exceptions.filter,
                     alerts/, persistence/: pool, withTransaction, migraciones); nunca importa de purchase/
migrations/          SQL
```

### Validación
- **Borde HTTP (DTO):** forma, tipos, formato (UUIDs) y `Idempotency-Key` (largo/charset) con `class-validator` + `ValidationPipe`.
- **Dominio (value objects):** solo `Money` (centavos enteros, no negativo, `equals`) y `TicketQuantity` (1..límite).

---

## 3. Modelo de datos

```sql
events    (id, name, max_tickets_per_account DEFAULT 4,
           reservation_ttl_minutes DEFAULT 10, max_hold_minutes DEFAULT 15)
sectors   (id, event_id, name, price_cents, capacity,
           available CHECK (available >= 0 AND available <= capacity))
purchases (id, user_id, event_id, sector_id, quantity, amount_cents, status,
           idempotency_key, request_hash, expires_at, created_at, updated_at,
           UNIQUE (user_id, idempotency_key))
  -- una sola compra activa por cuenta y evento:
  UNIQUE INDEX (user_id, event_id) WHERE status IN ('RESERVED','PAYMENT_PENDING')
payments  (payment_id PK, purchase_id, amount_cents,
           status CREATED|APPROVED|REJECTED|REFUND_PENDING|REFUNDED,
           created_at, updated_at)
  -- un solo pago aprobado "ganador" por compra:
  UNIQUE INDEX (purchase_id) WHERE status = 'APPROVED'
payment_inbox (payment_id, payment_status, source, received_at,
               PRIMARY KEY (payment_id, payment_status))      -- solo auditoría
outbox    (id, type ISSUE_TICKETS|REFUND_PAYMENT, purchase_id, payment_id,
           dedupe_key UNIQUE, status PENDING|DONE|FAILED, attempts, had_ambiguous_attempt,
           next_attempt_at, locked_until, last_error)
```

- Stock modelado como **contador por sector** (entradas generales, sin asientos numerados).
- **Tabla `payments`:** la restricción 2 es por cobro, no por compra. Cada pago creado en la pasarela tiene su fila y su propio ciclo (incluido el reembolso de pagos extra). **`payments` es la fuente de verdad del dinero**; `purchases.status` refleja el resultado de negocio. Cuando un reembolso se completa, una sola transacción actualiza el pago (`REFUNDED`) y, si corresponde, la compra (`REFUND_PENDING → REFUNDED`).
- **Pago extra aprobado:** como el índice permite un solo `APPROVED` por compra, un segundo pago aprobado se guarda **directamente** como `REFUND_PENDING` (nunca pasa por `APPROVED`).
- **Migración:** se edita `001_init.sql` (solo existe en la rama local, nunca corrió en un entorno) en vez de agregar una `002`.
- **`payment_inbox` no decide nada:** se inserta en la misma transacción que la transición, con `ON CONFLICT DO NOTHING`. El dedupe real lo dan las transiciones condicionales y `outbox.dedupe_key`.
- `request_hash`: misma `Idempotency-Key` con otro payload → 422.

---

## 4. Flujo

1. `POST /purchases` `{sectorId, quantity}` + header `Idempotency-Key` + usuario autenticado.
   - **Chequeo previo sin lock:** si `available < quantity` → "sin stock" sin abrir transacción (sold-out es el caso dominante en el pico).
   - En una transacción:
     - inserta la compra `RESERVED` con `ON CONFLICT DO NOTHING` (choque por idempotency key → devuelve la existente, o 422 si el payload difiere; choque por compra activa → error);
     - valida límite por cuenta (`RESERVED` + `PAYMENT_PENDING` + `PAID` + `ISSUED` + nueva ≤ límite del evento);
     - **último paso** `UPDATE sectors SET available = available - n WHERE id = ? AND available >= n`. Si no afecta filas → rollback.
2. `POST /purchases/:id/payment` (idempotente):
   - valida dueño y que no esté vencida;
   - `RESERVED → PAYMENT_PENDING` con transición condicional (es el "claim": solo un dispositivo gana) y extiende `expires_at` **como máximo hasta `created_at + max_hold`** (15 min por defecto, configurable por evento). La retención total de stock por compra nunca supera ese tope (salvo la gracia de §5 si la pasarela no responde);
   - fuera de transacción, crea el pago en la pasarela con **monto calculado por el servidor**, `reference = purchaseId` y vencimiento alineado con `expires_at`; guarda la fila en `payments` (`CREATED`);
   - si la compra ya está en `PAYMENT_PENDING` con un pago `CREATED` → devuelve **ese** pago (misma URL);
   - **si la compra está en `PAYMENT_PENDING` sin pago registrado** (timeout o caída al crear) → **primero busca en la pasarela por referencia**: si existe, lo registra y lo devuelve; solo si no existe crea uno nuevo;
   - si el pago anterior fue `REJECTED` y la ventana sigue abierta → permite crear uno nuevo.
3. La persona paga; la pasarela redirige al sitio. **El redirect nunca confirma**; el front hace polling de `GET /purchases/:id` (valida dueño).
4. `POST /webhooks/payments`:
   1. verifica firma HMAC (inválida → 401 + alerta);
   2. **re-consulta el pago a la pasarela por id** (no confía en el payload); si la pasarela no responde → 5xx para que reintente;
   3. en una transacción: registra en `payment_inbox` y aplica el resultado (lógica compartida con el reconciliador y el expirador, ver §5).
5. Worker de outbox: `ISSUE_TICKETS` → llama al servicio QR con `idempotencyKey = purchaseId` → `PAID → ISSUED`.

### Aplicar un pago aprobado (lógica única)
Valida monto y referencia contra la compra. Luego:

| Estado de la compra | Acción |
|---|---|
| `PAYMENT_PENDING` (o `RESERVED`) | `→ PAID` + encolar emisión. El pago queda `APPROVED` |
| `EXPIRED` | Re-reserva **solo si** hay stock **y** se sigue cumpliendo el límite por cuenta → `PAID`. Si no → reembolso de ese pago |
| `PAID`, `ISSUED`, `REFUND_PENDING`, `REFUNDED` | Pago extra → se guarda directo como `REFUND_PENDING` y se encola su reembolso (la compra no cambia) |
| Monto o referencia inválidos | Reembolso de ese pago + alerta crítica |

**Gana el primer pago aprobado**, no el primero creado (índice único parcial en `payments`).

Un pago **rechazado** marca la fila `REJECTED` y **no cambia la compra**: la persona puede reintentar hasta que venza la ventana.

---

## 5. Estados de la compra

```
RESERVED ──inicia pago────────────────▶ PAYMENT_PENDING
RESERVED ──pago aprobado (sin claim previo)──▶ PAID
RESERVED ──TTL vencido────────────────▶ EXPIRED              (libera stock)
PAYMENT_PENDING ──pago aprobado───────▶ PAID ──emisión OK──▶ ISSUED
PAYMENT_PENDING ──ventana vencida +
                  pasarela dice "no pagó"──▶ EXPIRED         (libera stock)
EXPIRED  ──pago tardío + stock + límite──▶ PAID              (re-reserva)
PAID     ──no-emisión confirmada──────▶ REFUND_PENDING       (libera stock)
REFUND_PENDING ──reembolso OK─────────▶ REFUNDED
```

- **Reembolsos que no cambian la compra:** en pago tardío sin stock o sin límite, monto/referencia inválidos o pago extra, solo el **pago** pasa a `REFUND_PENDING`; la compra conserva su estado (`EXPIRED`, `PAYMENT_PENDING`, `PAID`…). La compra pasa a `REFUND_PENDING` únicamente cuando se reembolsa el pago ganador por no-emisión confirmada.
- No existe `CANCELLED`: un rechazo no cancela, y la cancelación explícita queda fuera de alcance.
- **Expirador:** `RESERVED` vencida → `EXPIRED` directo. `PAYMENT_PENDING` vencida → **consulta la pasarela antes de liberar stock**: aprobado → aplica el pago; pendiente/rechazado/vencido → `EXPIRED`. **Si la pasarela no responde**, reintenta la consulta durante una gracia acotada (5 min, configurable) y después expira igual: el stock nunca queda retenido por una caída de la pasarela, y un pago que aparezca luego cae en la política de pago tardío.
- El dominio define las transiciones válidas; cada una se aplica con `UPDATE ... WHERE status = <from>`, así webhook, reconciliador, expirador y worker corren en paralelo sin aplicar dos veces el mismo cambio.

---

## 6. Manejo de fallas

| Falla | Mecanismo |
|---|---|
| Webhook duplicado / concurrente | Transición condicional + `outbox.dedupe_key` → una transición, una emisión |
| Webhook falso | Firma HMAC + re-consulta a la pasarela |
| Webhook nunca llega | **Reconciliador**: consulta la pasarela por referencia, **solo para compras con pago iniciado** (`PAYMENT_PENDING` y `EXPIRED` de las últimas 24 h con pagos; ventana configurable) |
| Pago aprobado justo al vencer la ventana | El expirador consulta la pasarela antes de liberar stock |
| Pasarela caída o timeout al crear el pago | Un timeout no prueba que el pago no exista: la compra **queda en `PAYMENT_PENDING`** sin pago registrado. El reintento de `StartPayment` y el expirador buscan primero por referencia; nunca se crea un segundo pago sin esa consulta. Si no se pudo crear, expira por el tope normal |
| Pasarela caída por horas | Ninguna retención supera el tope por compra + gracia (~20 min). Documentado: circuit breaker en `StartPayment` y pausa de venta por evento (decisión operativa) para evitar que el stock rote entre reservas que no pueden pagarse |
| Pago tardío (compra ya `EXPIRED`) | Re-reservar si hay stock y límite; si no, reembolso |
| Monto pagado ≠ monto de la compra | Reembolso + alerta crítica |
| Dos dispositivos inician pago | `StartPayment` idempotente; si igual hubiera dos pagos aprobados, el segundo se reembolsa |
| Caída entre crear el pago y guardarlo | El reconciliador lo encuentra por referencia y crea la fila |
| Servicio QR lento / 5xx / timeout / 408 / 429 | Outbox + backoff exponencial con jitter ±20% y tope de 5 min entre intentos, **durante hasta 6 h** (configurable). El stock ya está asegurado: no hay apuro por reembolsar |
| Servicio QR 4xx no transitorio | Mensaje `FAILED` + alerta crítica + compra queda `PAID` (puede ser un bug nuestro). El reembolso lo dispara una decisión explícita |
| Emisión agotó el plazo | Se consulta al servicio QR por la clave de idempotencia. **No emitida confirmada** → `PAID → REFUND_PENDING` + liberar stock + reembolso. **No se puede confirmar** (hubo timeouts) → no se libera stock ni se reembolsa: alerta crítica y revisión manual |
| Reembolso falla | Reintenta indefinidamente con backoff + alerta crítica |
| Caída del proceso a mitad | Cambio de estado y outbox en la misma transacción; worker toma mensajes con lease (`FOR UPDATE SKIP LOCKED` + `locked_until`) |

**Por qué no reembolsar ante emisión ambigua:** si el servicio QR emitió y respondió con timeout, reembolsar y liberar stock deja entradas emitidas + dinero devuelto + stock otra vez a la venta: viola la restricción 1, no solo la 2.

Los jobs (expirador, reconciliador, outbox) son commands invocables; en tests se disparan manualmente (deterministas), en producción los dispara un scheduler.

---

## 7. Seguridad y abuso

| Riesgo | Mitigación |
|---|---|
| Bots / reventa | Límite de entradas por cuenta y evento (4, configurable), **revalidado también en el pago tardío**; una compra activa por cuenta. Documentado: rate limit por cuenta/IP, captcha, sala de espera con tokens de admisión, antigüedad/verificación de cuenta |
| Acaparar stock sin pagar | TTL + ventana de pago + una compra activa por cuenta + límite. Documentado: tope de reservas expiradas por cuenta y evento (evita re-reservar en loop cada 10 min) |
| Doble click / reintentos de red | `Idempotency-Key` por usuario; mismo key con otro payload → 422 |
| Dos dispositivos | Índice único parcial + `StartPayment` idempotente + reembolso de pagos extra |
| Webhook falsificado | Firma HMAC + re-consulta a la pasarela |
| Manipulación de monto | El monto lo calcula el servidor; se valida contra el pago real |
| Obtener entradas sin pagar | Solo el pago re-consultado y aprobado mueve a `PAID`; el redirect no confirma nada |
| Ver compras ajenas | `GET /purchases/:id` y `POST .../payment` validan dueño |

---

## 8. Escalabilidad (×50 durante 15 min) — solo documentado

- **Fila del sector (contador caliente):** no se parte en buckets. Con transacción corta y el `UPDATE` atómico como último paso, el lock dura un round-trip; el límite real son las conexiones, no la fila. Buckets queda como evolución si una medición lo justifica.
- **Sold-out barato:** el chequeo previo sin lock evita INSERT + rollback en el caso dominante.
- **Sala de espera / fila virtual** con tokens de admisión: deja entrar al checkout a un ritmo que la base soporta.
- La mayor parte del tráfico es lectura de disponibilidad → caché / réplica (habilitado por CQRS).
- API stateless, escalado horizontal; pool de conexiones acotado (PgBouncer).
- Emisión asíncrona: el servicio QR lento no frena la confirmación de pagos.
- El reconciliador solo consulta compras con pago iniciado, para no chocar con el rate limit de la pasarela.
- Evolución: CQRS completo, circuit breaker hacia el servicio QR, TTL más corto en eventos populares.

---

## 9. Contrato con el front (solo documentado)

- **`Idempotency-Key`:** la genera el cliente al armar el intento de compra y la reutiliza en reintentos de red; se renueva solo si cambia sector o cantidad.
- **Después del redirect:** polling de `GET /purchases/:id` con backoff. El redirect no muestra "compra confirmada" por sí mismo.
- **Qué mostrar por estado:** `RESERVED` (contador + botón pagar), `PAYMENT_PENDING` (contador + retomar pago), `PAID` ("pago recibido, estamos emitiendo tus entradas"; como la emisión puede demorar hasta 6 h si el servicio QR está degradado, el mensaje aclara "te avisamos por mail cuando estén listas" y no promete inmediatez), `ISSUED` (entradas), `EXPIRED`, `REFUND_PENDING`/`REFUNDED`.
- **Contador:** usa `expires_at` del servidor, no el reloj del cliente.
- **Segundo dispositivo:** al intentar reservar recibe la compra activa existente y puede retomar el **mismo** pago.

---

## 10. Alertas y monitoreo

Puerto `AlertNotifier` (adaptador: log JSON; fake en tests; en prod PagerDuty/Slack):

| Alerta | Severidad | Disparo |
|---|---|---|
| `REFUND_RETRYING` | crítica | Reembolso supera 5 intentos |
| `ISSUANCE_NEEDS_REVIEW` | crítica | Emisión con error permanente, o plazo agotado sin poder confirmar la no-emisión |
| `ISSUANCE_REFUNDED` | warning | Plazo agotado, no-emisión confirmada y reembolso encolado |
| `PAYMENT_MISMATCH` | crítica | Monto/referencia del pago no coinciden |
| `WEBHOOK_INVALID_SIGNATURE` | warning | Firma inválida |

Documentado (no código): monitor de la invariante **por pago** ("pago `APPROVED` cuya compra no está `ISSUED`, o pago en `REFUND_PENDING`, hace más de N minutos": warning a los 15 min, crítica a la hora); antigüedad del outbox; % de pagos detectados por el reconciliador y no por webhook; tasa de error del servicio QR.

---

## 11. Tests (contra Postgres real)

| # | Escenario | Esperado |
|---|---|---|
| 1 | 50 reservas concurrentes sobre stock 10 | Exactamente 10 exitosas, `available = 0` |
| 2 | Mismo usuario, 2 dispositivos en paralelo (reserva e inicio de pago) | 1 sola compra activa, 1 solo pago creado |
| 3 | Webhook duplicado / concurrente | 1 transición, 1 mensaje de emisión |
| 4 | Monto pagado distinto | Reembolso + alerta, la compra no pasa a `PAID` |
| 5 | Pago tardío sobre compra vencida | Re-reserva si hay stock; si no, reembolso |
| 6 | Webhook que nunca llega | Reconciliador confirma |
| 7 | **Evasión del límite por pago tardío** (A expira con pago iniciado, B se paga, luego se paga A) | A se reembolsa; el usuario no supera el límite |
| 8 | **Emisión con timeouts hasta agotar el plazo** | No se libera stock ni se reembolsa; alerta de revisión |

Si sobra tiempo: mismo `Idempotency-Key` repetido; superar el límite por cuenta; firma inválida; segundo pago aprobado para la misma compra.

---

## 12. Registro de decisiones previstas (ADRs)

1. **Control de stock:** contador atómico condicional vs `SELECT FOR UPDATE` vs filas por asiento con `SKIP LOCKED` vs Redis.
2. **Confirmación de pago:** webhook + re-consulta + reconciliación vs solo webhook vs confiar en el redirect.
3. **Pago tardío y ventana de pago:** `PAYMENT_PENDING` + consultar antes de expirar + re-reserva condicionada vs período de gracia vs reembolsar siempre.
4. **Falla de emisión:** reintentar por horas y reembolsar solo con no-emisión confirmada vs pocos reintentos y reembolso automático vs emisión síncrona en el webhook.
5. (corto) SQL directo con `pg` vs ORM.
6. (corto) CQRS liviano con `@nestjs/cqrs` vs handlers inyectados sin bus vs CQRS completo.

---

## 13. Supuestos

- La autenticación existe; el `userId` llega resuelto (en la simulación, por header).
- La pasarela firma los webhooks con HMAC, su refund es idempotente y permite fijar un vencimiento al crear el pago. Si no permite vencimiento, el pago tardío queda cubierto por la política de §4.
- La referencia propia **no** es única en la pasarela (puede haber más de un pago por compra).
- El servicio QR acepta una clave de idempotencia, permite consultar una emisión por esa clave y distingue errores transitorios de permanentes.
- Una compra es de un solo sector; una sola compra activa por cuenta y evento.
- Entradas generales por sector, sin asientos numerados; una sola moneda; montos en centavos enteros.

---

## 14. Decisiones de producto tomadas

| Tema | Valor |
|---|---|
| TTL de reserva | 10 min por defecto, configurable por evento |
| Retención máxima por compra | Iniciar el pago extiende la reserva hasta como máximo 15 min desde su creación (`max_hold_minutes`, configurable por evento) |
| Timeout al crear el pago | La compra queda en `PAYMENT_PENDING`; antes de crear otro pago se busca por referencia |
| Pago rechazado | No cancela; se puede reintentar dentro de la ventana |
| Pago tardío | Re-reservar si hay stock y límite; si no, reembolsar |
| Falla de emisión | Reintentar hasta 6 h; reembolso solo con no-emisión confirmada; si es ambiguo, revisión manual |
| Límite por cuenta | 4 entradas por evento, configurable por evento |

---

## 15. Limitaciones conocidas (van al entregable)

1. **Emisión ambigua sin endpoint de consulta/anulación:** si el servicio QR no permite consultar por clave de idempotencia, todo plazo agotado termina en revisión manual.
2. **Acaparamiento en loop:** el tope de reservas expiradas por cuenta está documentado, no implementado.
3. **Límite por cuenta** se evade con múltiples cuentas: depende de controles fuera de alcance (verificación de identidad).
4. **Reembolso que nunca se completa:** queda en alerta crítica e intervención manual.
5. **Pagos aprobados días después** (fuera de la ventana del reconciliador): dependen del webhook tardío; la lógica de §4 los reembolsa.
6. **Fila caliente:** no se midió bajo carga real; buckets queda como evolución.
7. **Costo de `@nestjs/cqrs`** en un repo chico: indirección asumida (ADR 6).

---

## 16. Cambios respecto de v1

- Nuevo estado `PAYMENT_PENDING`; el expirador consulta la pasarela antes de liberar stock de compras con pago iniciado.
- Nueva tabla `payments`; gana el primer pago **aprobado**; `StartPayment` idempotente.
- Se elimina `CANCELLED`: un pago rechazado no cancela la compra.
- Pago tardío revalida el límite por cuenta.
- Emisión: de 5 intentos (~4 min) a reintentos por hasta 6 h; 408/429 transitorios; 4xx permanente → retener + alerta; nunca se reembolsa ni se libera stock con emisión ambigua.
- `payment_inbox` pasa a ser solo auditoría, en la misma transacción que la transición.
- Chequeo previo de stock sin lock; ninguna transacción abierta durante llamadas externas.
- `GET /purchases/:id` valida dueño; `Idempotency-Key` con otro payload → 422.
- Reconciliador acotado a compras con pago iniciado.
- Alcance: value objects reducidos a `Money` y `TicketQuantity`; se quita `GetEventAvailability`; ADRs reordenados (4 de negocio + 2 cortos); tests reducidos a 8.
- Nueva sección de contrato con el front; §14 de v1 pasa a "Limitaciones conocidas".

### Ajustes v2.1
- La ventana de pago ya no se suma al TTL: tope total de retención de 15 min por compra (`max_hold_minutes`), en vez de ~25 min que cubrían todo el pico de 15 min.
- Timeout al crear el pago: la compra queda en `PAYMENT_PENDING` y se busca por referencia antes de crear otro pago (en v2 volvía a `RESERVED` y podía generar pagos duplicados).
- Pago extra aprobado se guarda directo como `REFUND_PENDING`.
- `payments` es la fuente de verdad del dinero; reembolso completado actualiza pago y compra en una transacción.
- Contrato con el front: mensaje de emisión demorada en `PAID`.
- Se edita `001_init.sql` en vez de agregar una migración nueva.

---

## 17. Orden de implementación

| Tarea | Contenido | Estado |
|---|---|---|
| T1 | Scaffold: TS + pg + migración + harness Testcontainers | ✅ hecho |
| T2 | Esqueleto del documento de diseño y de los ADRs (títulos + decisión en una línea) | ✅ hecho |
| T3 | Migración v2 editando `001_init.sql` (`payments`, `PAYMENT_PENDING`, `max_hold_minutes`) + reserva con chequeo previo, tests 1–2 (parte reserva) | ✅ hecho |
| T4 | StartPayment idempotente + webhook + lógica única de pago aprobado, tests 2–5 y 7 | pendiente |
| T5 | Expirador (consulta pasarela) + reconciliador, test 6 | pendiente |
| T6 | Outbox + emisión + reembolso + alertas, test 8 | pendiente |
| T7 | Completar ADRs, documento de diseño y README con supuestos y limitaciones | pendiente |

Si el tiempo no alcanza, se recorta T6 al mínimo (encolar emisión + worker simple) y lo demás queda documentado en §15.
