# ADR 0001 — Control de stock por sector

- **Estado:** aceptada
- **Decisión (resumen):** contador por sector con decremento atómico condicional (`UPDATE ... WHERE available >= n`) como último paso de una transacción corta.

## Contexto

_Pendiente (T7)._

## Alternativas consideradas

1. Contador con decremento atómico condicional.
2. `SELECT ... FOR UPDATE` sobre el sector y decremento en código.
3. Una fila por entrada y reserva con `FOR UPDATE SKIP LOCKED`.
4. Contador en Redis (`DECRBY`) con Postgres como respaldo.

## Decisión

_Pendiente (T7)._

## Por qué se descartaron las otras

_Pendiente (T7)._

## Consecuencias

_Pendiente (T7)._
