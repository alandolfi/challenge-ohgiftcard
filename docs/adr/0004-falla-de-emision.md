# ADR 0004 — Emisión de entradas y sus fallas

- **Estado:** aceptada
- **Decisión (resumen):** emisión asíncrona vía outbox con reintentos por hasta 6 h; se reembolsa solo con no-emisión confirmada; si es ambiguo, revisión manual.

## Contexto

- Servicio de emisión: "de otro equipo, con su propia base de datos y una API REST que a veces responde lento o con errores."
- Restricción 2: "Nunca se cobra a alguien sin que termine con sus entradas emitidas o con la devolución del dinero."
- Restricción 1: "Nunca se venden más entradas que el stock de un sector."
- Cuando la emisión se intenta, el pago ya está confirmado y el stock ya está asegurado: no hay apuro por reembolsar.

## Alternativas consideradas

1. Outbox + reintentos largos + reembolso solo con no-emisión confirmada.
2. Outbox + pocos reintentos (≈4 min) y reembolso automático.
3. Llamada síncrona al servicio QR dentro del webhook.

## Decisión

Alternativa 1:

- `PAYMENT_PENDING → PAID` y el mensaje `ISSUE_TICKETS` se escriben **en la misma transacción** (outbox, `dedupe_key` única). Un worker toma mensajes con lease (`FOR UPDATE SKIP LOCKED` + `locked_until`) y llama al servicio QR con `idempotencyKey = purchaseId`; éxito → `PAID → ISSUED`.
- **Transitorios** (5xx, timeout, 408, 429): backoff exponencial con jitter ±20 % vía `next_attempt_at`, tope de 5 min entre intentos, **durante hasta 6 h** (configurable).
- **4xx no transitorio:** mensaje `FAILED` + alerta crítica; la compra queda `PAID` (puede ser un bug nuestro); el reembolso requiere una decisión explícita.
- **Plazo agotado:** se consulta al servicio QR por la clave de idempotencia. **No-emisión confirmada** → `PAID → REFUND_PENDING` + liberar stock + reembolso (alerta `ISSUANCE_REFUNDED`). **No se puede confirmar** (hubo timeouts) → no se reembolsa ni se libera stock: alerta crítica `ISSUANCE_NEEDS_REVIEW` y revisión manual.

**Por qué nunca se reembolsa ni se libera stock ante emisión ambigua:** si el servicio QR emitió y solo se perdió la respuesta (timeout), reembolsar y liberar stock deja entradas emitidas **más** dinero devuelto **más** ese stock otra vez a la venta. Se venderían entradas que ya existen: viola la restricción 1, no solo la 2. La revisión manual es el único camino que no rompe ninguna de las dos.

## Por qué se descartaron las otras

2. **Pocos reintentos y reembolso automático:** una degradación de pocos minutos de un servicio que "a veces responde lento" convierte ventas válidas en reembolsos, y el reembolso automático tras timeouts cae exactamente en el caso ambiguo descripto arriba (viola la restricción 1).
3. **Síncrona en el webhook:** la latencia y los errores del servicio QR frenan la confirmación de pagos en el pico y provocan reintentos del webhook; además obligaría a decidir qué hacer con el pago si la emisión falla dentro del webhook, y rompe la regla de no tener transacciones abiertas durante llamadas externas.

## Consecuencias

- La persona puede ver su compra en `PAID` hasta 6 h si el servicio QR está degradado; el contrato con el front muestra "estamos emitiendo tus entradas, te avisamos por mail" sin prometer inmediatez.
- Supuesto: el servicio QR acepta clave de idempotencia, permite consultar una emisión por esa clave y distingue errores transitorios de permanentes (plan §13). Limitación §15.1: sin consulta por clave, todo plazo agotado termina en revisión manual.
- Los reembolsos reintentan indefinidamente con alerta `REFUND_RETRYING`; uno que nunca se completa requiere intervención manual (limitación §15.4).
- Circuit breaker hacia el servicio QR: documentado como evolución, no implementado.
