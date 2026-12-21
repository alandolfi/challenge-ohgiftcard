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

## Tasks
- [ ] T1 (S9) Scaffold NestJS + pg + migraciones SQL + harness Testcontainers — inline — commit: -
- [ ] T2 (S1, S4, S11) Reserva: decremento atómico, 1 reserva activa por usuario/evento, idempotency key, límite por cuenta + tests concurrencia — inline — Risk: item 4 — commit: -
- [ ] T3 (S1) Expiración de reservas libera stock (transición condicional) + tests — inline — commit: -
- [ ] T4 (S2, S5, S11) Webhook: firma, re-consulta a pasarela, inbox idempotente, validación de monto, pago tardío (re-reserva o reembolso) + tests — inline — Risk: item 2 — commit: -
- [ ] T5 (S2, S5) Reconciliador por referencia para webhooks que no llegan + tests — inline — commit: -
- [ ] T6 (S2, S6) Outbox + worker de emisión con reintentos/idempotencia, reembolso ante falla definitiva + tests — inline — commit: -
- [ ] T7 (S8) ADRs (≥3) en docs/adr — inline — commit: -
- [ ] T8 (S3, S7, S10) docs/diseno.md + README con supuestos — inline — commit: -

## Log
- L1 Usuario: "@"Challenge técnico — Software Engineer 2 Fullstack.html" empezemos a pensas esta solucion quey hacer foco en lo que tenemos que entregar."
- L2 Decisiones del usuario: stack "types, node (nestjs) + postgress"; tests "PostgreSQL real vía Docker (testcontainers/compose)"; docs en "Español".
- L3 Usuario: "vamos con pg" (SQL directo con `pg`, sin ORM; registrar como ADR).
- L4 Engram no disponible en esta sesión: sin mirror `odd/ticket-checkout/tasks`.
- L5 Usuario: "otra cosa que quiero ver es el tema de la estructura de la api, podemos armar un arquitectura hexagonal". Decisión: un bounded context `checkout` con domain/application(ports, use-cases)/infrastructure(http, persistence, fakes); puertos expresan operaciones atómicas (tryReserve, transition) para no reintroducir leer-calcular-guardar; UnitOfWork para transacciones multi-tabla. Se registra como ADR en T7.
