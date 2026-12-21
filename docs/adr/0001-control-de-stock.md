# ADR 0001 — Control de stock por sector

- **Estado:** aceptada
- **Decisión (resumen):** contador por sector con decremento atómico condicional (`UPDATE ... WHERE available >= n`) como último paso de una transacción corta.

## Contexto

- Restricción 1: "Nunca se venden más entradas que el stock de un sector."
- Restricción 3: "Al abrir la venta de un evento popular, el tráfico se multiplica por 50 durante 15 minutos." Miles de personas compiten por la misma fila de sector en los mismos minutos.
- Supuesto (plan §13): entradas generales por sector, sin asientos numerados. Basta con saber *cuántas* quedan, no *cuáles*.

## Alternativas consideradas

1. Contador con decremento atómico condicional.
2. `SELECT ... FOR UPDATE` sobre el sector y decremento en código.
3. Una fila por entrada y reserva con `FOR UPDATE SKIP LOCKED`.
4. Contador en Redis (`DECRBY`) con Postgres como respaldo.

## Decisión

Alternativa 1. `sectors.available` con `CHECK (available >= 0 AND available <= capacity)` y, como **último paso** de la transacción de reserva:

```sql
UPDATE sectors SET available = available - $n WHERE id = $id AND available >= $n
```

Si no afecta filas, rollback y "sin stock". Antes de abrir la transacción hay un **chequeo previo sin lock** (`available < n` → "sin stock"), porque el sold-out es el caso dominante en el pico. El puerto lo expone como `SectorRepository.tryReserve(sectorId, qty): boolean`. La re-reserva de un pago tardío (ADR 0003) usa la misma operación.

## Por qué se descartaron las otras

2. **`SELECT FOR UPDATE`:** el lock sobre la fila caliente dura lectura + lógica + escritura (más round-trips) y la corrección depende de que todo el código respete el patrón leer → modificar → guardar; un camino que lo omita sobrevende. El `UPDATE` condicional da la misma garantía en una sola sentencia.
3. **Fila por entrada + `SKIP LOCKED`:** sirve para asientos numerados, que no existen en este modelo. Multiplica filas y complejidad (crear, liberar y contar entradas) sin aportar una garantía que el contador no dé.
4. **Redis:** agrega una segunda fuente de verdad del stock que hay que mantener consistente con Postgres ante caídas y reembolsos, más infraestructura. Con transacción corta el lock dura un round-trip y el límite real son las conexiones, no la fila (plan §8).

## Consecuencias

- La restricción 1 la garantiza la base (sentencia condicional + `CHECK`), no el código de aplicación.
- La fila del sector es un punto caliente. **No se midió bajo carga real** (limitación §15.6); repartir el contador en buckets queda como evolución si una medición lo justifica. La contención se mitiga con el chequeo previo, la transacción corta, el pool acotado (PgBouncer) y la sala de espera documentada (plan §8).
- No soporta asientos numerados; si aparecieran, se revisa esta decisión (la alternativa 3 sería la candidata).
