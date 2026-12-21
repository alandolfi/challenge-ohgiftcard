# ADR 0003 — Ventana de pago, retención de stock y pago tardío

- **Estado:** aceptada
- **Decisión (resumen):** estado `PAYMENT_PENDING` con tope de retención de 15 min por compra; el expirador consulta la pasarela antes de liberar stock; un pago tardío re-reserva si hay stock y límite, si no se reembolsa.

## Contexto

_Pendiente (T7)._

## Alternativas consideradas

1. `PAYMENT_PENDING` + tope de retención + consulta antes de expirar + re-reserva condicionada.
2. Período de gracia fijo antes de liberar stock, sin consultar la pasarela.
3. Reembolsar siempre cualquier pago que llegue después del vencimiento.
4. Ventana de pago que se suma al TTL de reserva (≈25 min de retención).

## Decisión

_Pendiente (T7)._

## Por qué se descartaron las otras

_Pendiente (T7)._

## Consecuencias

_Pendiente (T7)._
