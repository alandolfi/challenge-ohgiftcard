# ADR 0005 — SQL directo con `pg` en lugar de un ORM

- **Estado:** aceptada
- **Decisión (resumen):** acceso a datos con `pg` y SQL explícito detrás de puertos atómicos (arquitectura hexagonal).

## Contexto

Las restricciones 1 ("Nunca se venden más entradas que el stock de un sector") y 4 (dos dispositivos a la vez) se garantizan en la base: `UPDATE ... WHERE available >= n`, `UPDATE ... WHERE status = <from>`, `ON CONFLICT DO NOTHING`, índices únicos parciales y `FOR UPDATE SKIP LOCKED`. La herramienta de acceso a datos tiene que dejar esas garantías a la vista.

## Alternativas consideradas

1. `pg` con SQL explícito.
2. TypeORM.
3. Prisma.
4. Kysely (query builder tipado).

## Decisión

Alternativa 1, combinada con **hexagonal con puertos atómicos**: los puertos exponen operaciones atómicas (`SectorRepository.tryReserve`, `PurchaseRepository.transition(id, from, to)`), **nunca** leer → modificar → guardar; `UnitOfWork.run(fn)` agrupa operaciones multi-tabla. Así el SQL explícito queda en los adaptadores y el dominio no puede expresar la operación insegura. Mecánica: cada puerto es una clase abstracta en `src/purchase/domain/` (p. ej. `export abstract class SectorRepository`), usada directamente como token de inyección de Nest; los adaptadores `Pg*` de `src/purchase/infrastructure/persistence/` la implementan y `purchase.module.ts` los conecta (`{ provide: UnitOfWork, useClass: PgUnitOfWork }`). El pool se inyecta por la clase `Pool` de `pg`.

## Por qué se descartaron las otras

2. **TypeORM:** el camino fácil (`find` → modificar → `save`) produce sobreventa, y las piezas críticas (índices parciales, `SKIP LOCKED`, filas afectadas de un `UPDATE` condicional) terminan en SQL crudo igual.
3. **Prisma:** mismo problema de fondo: la garantía queda escondida en la API del cliente y lo crítico requiere SQL crudo; agrega además un esquema y un generador paralelos a la migración SQL.
4. **Kysely:** no tiene el riesgo de leer → modificar → guardar y aporta tipado, pero es una dependencia más para pocas consultas críticas, en un alcance acotado.

## Consecuencias

- Sin tipado de consultas: los adaptadores mapean filas a mano; lo cubren los tests contra Postgres real (Testcontainers).
- Las migraciones son SQL plano (`001_init.sql`).
