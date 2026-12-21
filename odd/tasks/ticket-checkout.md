# Feature: ticket-checkout
Núcleo del flujo de compra de entradas (reserva de stock + confirmación de pago con webhook + emisión), con documento de diseño y ADRs.
Stack: TypeScript, NestJS, PostgreSQL con `pg` directo (sin ORM), tests contra Postgres real vía Testcontainers. Docs en español.

## Specs
- S1 Restricción: "Nunca se venden más entradas que el stock de un sector."
- S2 Restricción: "Nunca se cobra a alguien sin que termine con sus entradas emitidas o con la devolución del dinero."
- S3 Restricción: "Al abrir la venta de un evento popular, el tráfico se multiplica por 50 durante 15 minutos."
- S4 Restricción: "Una misma persona puede intentar comprar desde dos dispositivos a la vez."
- S5 Pasarela: "Permite crear un pago con un monto y una referencia propia, consultar un pago por id o por esa referencia, y devolverlo. Confirma el pago por webhook a un endpoint público de la plataforma y, al terminar el pago, redirige a la persona de vuelta al sitio. El webhook puede llegar tarde, duplicado o no llegar nunca."
- S6 Emisión: "Un servicio de emisión de entradas (QR) de otro equipo, con su propia base de datos y una API REST que a veces responde lento o con errores."
- S7 Entregable: "Documento de diseño (2–3 páginas): flujo, estados de la compra, manejo de fallas, riesgos de seguridad y abuso, y cómo escala."
- S8 Entregable: "Registro de decisiones: al menos 3 decisiones, cada una con las alternativas consideradas, la elegida y por qué descartaste las otras."
- S9 Entregable: "Implementación del núcleo: la reserva de stock y la confirmación del pago (webhook incluido), con tests de los casos de falla o abuso que consideres más riesgosos. No hace falta frontend ni infraestructura real; podés simular la pasarela y el servicio de emisión."
- S10 "Si asumís algo que el enunciado no dice, escribilo."
- S11 Contexto: "Las entradas de esos eventos se revenden más caras, así que hay incentivo para automatizar compras y para conseguir entradas sin pagarlas. Para comprar hace falta una cuenta en la plataforma."
- S12 Decisión TTL de reserva: 10 minutos (L8: "okey podemos subir a 10min el tiempo de servea?"), configurable "Por evento (columna en events, default 10)" (L12). v2.1 (L14): "Tope total de 15 min por compra": iniciar el pago extiende expires_at como máximo hasta created_at + 15 min (`max_hold_minutes`, por evento); gracia de 5 min solo si la pasarela no responde al expirar (plan §4, §5, §14).
- S13 Decisión pago tardío: "Re-reservar si hay stock; si no, reembolsar". v2 (L13): "Re-reservar si hay stock y límite; si no, reembolsar" (plan §4).
- S14 Decisión falla de emisión (v2, L13, reemplaza N=5): "Reintentar hasta 6 h; reembolso solo con no-emisión confirmada; si es ambiguo, revisión manual" (plan §6, §14). 4xx no transitorio → FAILED + alerta crítica, compra queda PAID.
- S15 Decisión límite: "4 (configurable por evento)" entradas por cuenta por evento.
- S16 Plan vigente: `docs/plan.md` (L13) es la fuente de verdad y reemplaza lo siguiente donde difiera. Plan original (L7): flujo POST /purchases → POST /purchases/:id/payment → webhook (firma + re-consulta + validación de monto) → outbox → emisión; jobs expirador, reconciliador y worker de outbox; tests de los 11 escenarios de falla/abuso; ADRs: pg sin ORM, hexagonal con puertos atómicos, control de stock, confirmación de pago, emisión con outbox.
- S17 Decisión CQRS (L9): "CQRS liviano con @nestjs/cqrs": commands (pasan por dominio + UnitOfWork) y queries (SELECT directo a DTO) separados, misma Postgres, despachados con CommandBus/QueryBus. El estado de la compra se lee de la base principal (read-your-writes); disponibilidad del catálogo puede ir a réplica/caché (documentado). CQRS completo queda como evolución en el diseño. Se registra como ADR.
- S18 Reintentos (L10, ajustado v2 L13): backoff exponencial con jitter ±20% vía outbox.next_attempt_at (sin sleep), tope de 5 min entre intentos, durante hasta 6 h; 5xx/timeout/408/429 transitorios; al agotar, ver S14. Reembolsos reintentan indefinidamente con alerta. Circuit breaker solo documentado.
- S19 Alertas (L11): puerto AlertNotifier (adaptador log JSON + fake en tests). Alertas v2 (L13): REFUND_RETRYING (crítica), ISSUANCE_NEEDS_REVIEW (crítica), ISSUANCE_REFUNDED (warning), PAYMENT_MISMATCH (crítica), WEBHOOK_INVALID_SIGNATURE (warning). Documentado: monitor de invariante por pago (plan §10).
- S20 Value objects (v2, L13): solo `Money` y `TicketQuantity`; `Idempotency-Key` (largo/charset) e IDs se validan en el DTO (class-validator + ValidationPipe).
- S22 Timeout al crear el pago (L14): "Quedar en PAYMENT_PENDING y buscar por referencia" antes de crear otro pago.
- S23 Ajustes aceptados (L14, "Sí, incorporalas"): pago extra aprobado directo a REFUND_PENDING; `payments` fuente de verdad del dinero (reembolso completado actualiza pago y compra en una transacción); mensaje de emisión demorada en el contrato con el front; se edita `001_init.sql` en vez de crear `002`.
- S21 Modelo v2 (L13): estado `PAYMENT_PENDING`, sin `CANCELLED`; tabla `payments` con un solo pago APPROVED por compra; `StartPayment` idempotente; `request_hash` (misma key, otro payload → 422); `payment_inbox` solo auditoría; chequeo previo de stock sin lock; ninguna transacción abierta durante llamadas externas; tests reducidos a 8 (plan §11).

## Tasks
Orden según plan §17.
- [x] T1 (S9) Scaffold: TS + pg + migración + harness Testcontainers — inline — commit: 2f4eb8b
- [x] T2 (S7, S8) Esqueleto del documento de diseño y de los ADRs (títulos + decisión en una línea) — inline — commit: 42ff862
- [x] T3 (S1, S4, S11, S12, S21, S23) Migración v2 (editando 001) + reserva con chequeo previo, tests 1–2 (parte reserva) — inline — Risk: item 4 — commit: c4b767f
- [ ] T4 (S2, S5, S13, S21, S22, S23) StartPayment idempotente + webhook + lógica única de pago aprobado, tests 2–5 y 7 — inline — Risk: item 2 — commit: -
- [ ] T5 (S2, S5, S12) Expirador (consulta pasarela) + reconciliador, test 6 — inline — commit: -
- [ ] T6 (S2, S6, S14, S18, S19) Outbox + emisión + reembolso + alertas, test 8 — inline — commit: -
- [ ] T7 (S3, S7, S8, S10, S17) Completar ADRs, documento de diseño y README con supuestos y limitaciones — inline — commit: -

## Log
- L1 Usuario: "@"Challenge técnico — Software Engineer 2 Fullstack.html" empezemos a pensas esta solucion quey hacer foco en lo que tenemos que entregar."
- L2 Decisiones del usuario: stack "types, node (nestjs) + postgress"; tests "PostgreSQL real vía Docker (testcontainers/compose)"; docs en "Español".
- L3 Usuario: "vamos con pg" (SQL directo con `pg`, sin ORM; registrar como ADR).
- L4 Engram no disponible en esta sesión: sin mirror `odd/ticket-checkout/tasks`.
- L5 Usuario: "otra cosa que quiero ver es el tema de la estructura de la api, podemos armar un arquitectura hexagonal". Decisión: un bounded context `checkout` con domain/application(ports, use-cases)/infrastructure(http, persistence, fakes); puertos expresan operaciones atómicas (tryReserve, transition) para no reintroducir leer-calcular-guardar; UnitOfWork para transacciones multi-tabla. Se registra como ADR en T7.
- L6 Usuario: "esperenis a teminar de armar el plan antes de avanzar con la implementacion". Implementación pausada en T2 (dominio y puertos escritos, sin commit) hasta cerrar el plan.
- L7 Plan presentado (flujo, estados, jobs, 11 escenarios de test, 5 ADRs, supuestos). Respuestas del usuario: TTL "5 minutos"; pago tardío "Re-reservar si hay stock; si no, reembolsar"; falla emisión "Reintentar N veces y después reembolsar"; límite "4 (configurable por evento)".
- L8 Usuario: "okey podemos subir a 10min el tiempo de servea?" → S12 pasa a 10 minutos.
- L9 Usuario: "okey, a nivel implementacion podemos implementar CQRS para separar la lecturas de la escritura". Elección: "CQRS liviano con @nestjs/cqrs" → S17.
- L10 Usuario sobre backoff: "si estamos bien" → S18.
- L11 Usuario: "el tema de la alerta que vamos a configurar para la misma?" → propuesta aceptada ("okey") → S19.
- L12 Usuario: "okey para el tema de los inputs que tenemos tendriamos que implementar value-object?" → elecciones: "Money, TicketQuantity e IdempotencyKey" (S20); TTL "Por evento (columna en events, default 10)" (S12).
- L13 Usuario: "actualize el plan dejando una v2" → `docs/plan.md` pasa a ser el plan vigente; se reescriben S12, S13, S14, S16, S18, S19, S20, se agrega S21 y se reordenan las tareas según plan §17. El código de dominio/puertos sin commit (con CANCELLED e IdempotencyKey) queda desactualizado y se adapta en T3.
- L14 Observaciones sobre v2 respondidas: retención "Tope total de 15 min por compra"; timeout al crear el pago "Quedar en PAYMENT_PENDING y buscar por referencia"; observaciones 3–6 "Sí, incorporalas". Plan actualizado como v2.1 (§16).
- L15 Plan cerrado (v2.1). Commit 3972022 (docs del plan + tracking). Límite de slice: hasta acá van 2 commits (scaffold + plan); la implementación arranca un slice nuevo.
- L16 Usuario: "dejemos una sola version del plan elimina la que no iria" → se elimina el plan v1 y `docs/plan-v2.md` pasa a `docs/plan.md` (v2.1).
- L17 T3 verificado: npm test 3 suites / 9 tests en verde (Postgres real). Commit c4b767f. Risk: item 4 (concurrencia) cubierto por test de 50 reservas concurrentes y dos dispositivos.
- L18 ADRs 0001–0006 completados por worker (mxxlh1ax-2-8ssu). Plan §5 aclarado: RESERVED→PAID, reembolsos que no cambian la compra; §6 ventana del reconciliador 24 h; §17 estados al día.
