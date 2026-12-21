# ADR 0004 — Emisión de entradas y sus fallas

- **Estado:** aceptada
- **Decisión (resumen):** emisión asíncrona vía outbox con reintentos por hasta 6 h; se reembolsa solo con no-emisión confirmada; si es ambiguo, revisión manual.

## Contexto

_Pendiente (T7)._

## Alternativas consideradas

1. Outbox + reintentos largos + reembolso solo con no-emisión confirmada.
2. Outbox + pocos reintentos (≈4 min) y reembolso automático.
3. Llamada síncrona al servicio QR dentro del webhook.

## Decisión

_Pendiente (T7)._

## Por qué se descartaron las otras

_Pendiente (T7)._

## Consecuencias

_Pendiente (T7)._
