# ADR 0006 — CQRS liviano con `@nestjs/cqrs`

- **Estado:** aceptada
- **Decisión (resumen):** commands y queries separados con CommandBus/QueryBus sobre la misma base; las queries leen de la principal.

## Contexto

Restricción 3: "el tráfico se multiplica por 50 durante 15 minutos", y la mayor parte es lectura de disponibilidad. La escritura necesita dominio + UnitOfWork + puertos atómicos; la lectura no. Después del redirect, el front hace polling del estado de la compra y debe ver su propia escritura.

## Alternativas consideradas

1. CQRS liviano con `@nestjs/cqrs`.
2. CQRS liviano con handlers inyectados, sin bus.
3. CQRS completo con modelo de lectura proyectado por eventos.
4. Sin CQRS: servicios de aplicación únicos.

## Decisión

Alternativa 1. Commands (`ReserveTickets`, `StartPayment`, `HandlePaymentWebhook`, jobs) pasan por dominio + UnitOfWork; queries (`GetPurchaseStatus`) van de SELECT a DTO. Misma Postgres. El estado de la compra se lee de la **base principal** (read-your-writes); la disponibilidad puede ir a réplica/caché (documentado). Mecánica: una carpeta por caso de uso en `src/purchase/application/<caso-de-uso>/` con `<Accion>Command.ts`/`<Accion>Query.ts` y `<Accion>Handler.ts`; el lado query lee por el puerto `PurchaseReadModel` (clase abstracta en `domain/`, adaptador `PgPurchaseReadModel`).

## Por qué se descartaron las otras

2. **Handlers sin bus:** menos indirección, pero no es lo idiomático en NestJS; se prefirió la convención del framework.
3. **CQRS completo:** consistencia eventual (el polling podría no ver su propio pago) e infraestructura de eventos que no aporta al núcleo. Queda como evolución.
4. **Sin CQRS:** la lectura pagaría el costo del camino de escritura, no queda enumerado qué cambia el estado y separar lecturas hacia réplica/caché es menos directo.

## Consecuencias

- CQRS no da garantías de consistencia: las da la base (ADR 0001, 0005).
- Costo asumido: con pocos commands y una query, el bus agrega indirección (el handler se encuentra por convención) (limitación §15.7).
