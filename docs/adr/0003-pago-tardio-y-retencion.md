# ADR 0003 — Ventana de pago, retención de stock y pago tardío

- **Estado:** aceptada
- **Decisión (resumen):** estado `PAYMENT_PENDING` con tope de retención de 15 min por compra; el expirador consulta la pasarela antes de liberar stock; un pago tardío re-reserva si hay stock y límite, si no se reembolsa.

## Contexto

- Restricción 1 (no sobrevender) y restricción 2 ("Nunca se cobra a alguien sin que termine con sus entradas emitidas o con la devolución del dinero").
- Restricción 3: el pico dura 15 minutos; stock retenido por reservas que no se pagan es stock que no se vende en el pico.
- Restricción 4: "Una misma persona puede intentar comprar desde dos dispositivos a la vez."
- La pasarela es externa: el webhook puede llegar tarde, y un pago puede aprobarse justo cuando vence la reserva. Hay incentivo para acaparar stock sin pagar.

## Alternativas consideradas

1. `PAYMENT_PENDING` + tope de retención + consulta antes de expirar + re-reserva condicionada.
2. Período de gracia fijo antes de liberar stock, sin consultar la pasarela.
3. Reembolsar siempre cualquier pago que llegue después del vencimiento.
4. Ventana de pago que se suma al TTL de reserva (≈25 min de retención).

## Decisión

Alternativa 1:

- **Reserva:** TTL de 10 min (`reservation_ttl_minutes`, por evento).
- **Iniciar el pago:** `RESERVED → PAYMENT_PENDING` con transición condicional (solo un dispositivo gana) y extiende `expires_at` **como máximo hasta `created_at + max_hold_minutes`** (15 min por defecto, por evento). El pago se crea en la pasarela con vencimiento alineado a `expires_at`.
- **Timeout al crear el pago:** un timeout no prueba que el pago no exista. La compra **queda en `PAYMENT_PENDING`** sin pago registrado; el reintento de `StartPayment` y el expirador **buscan primero por referencia** y solo crean un pago nuevo si no existe.
- **Expirador:** `RESERVED` vencida → `EXPIRED`. `PAYMENT_PENDING` vencida → consulta la pasarela: aprobado → aplica el pago; si no → `EXPIRED` y libera stock. Si la pasarela no responde, reintenta durante una gracia acotada (5 min, configurable) y expira igual.
- **Pago tardío** sobre `EXPIRED`: re-reserva con el mismo `UPDATE` condicional (ADR 0001) **solo si** hay stock **y** se sigue cumpliendo el límite por cuenta → `PAID`. Si no → reembolso de ese pago.

## Por qué se descartaron las otras

2. **Gracia fija sin consultar:** no elimina la carrera, solo la corre: un pago aprobado al final de la gracia sigue encontrando el stock liberado. Y retiene stock de todas las compras vencidas, se haya pagado o no.
3. **Reembolsar siempre:** cumple la restricción 2, pero pierde ventas que podían concretarse cuando todavía hay stock, y hace pagar el costo de un webhook demorado a la persona que sí pagó.
4. **Ventana sumada al TTL (≈25 min):** una reserva no pagada retendría stock más que todo el pico de 15 min, lo que favorece el acaparamiento justo cuando más demanda hay.

## Consecuencias

- Retención máxima por compra: 15 min, o ~20 min si la pasarela no responde al vencer (tope + gracia). Nunca indefinida por una caída de la pasarela.
- La re-reserva revalida el límite por cuenta: evita evadirlo dejando expirar compras con pago iniciado y pagándolas después (test 7).
- Un pago rechazado no cancela la compra: se puede reintentar dentro de la ventana. No existe `CANCELLED`.
- Si dos dispositivos llegaran a generar dos pagos aprobados, gana el primero **aprobado** (índice único parcial en `payments`); el otro se guarda como `REFUND_PENDING` y se reembolsa.
- Acaparamiento en loop (re-reservar cada 10 min): el tope de reservas expiradas por cuenta está documentado, no implementado (limitación §15.2).
- Pasarela caída por horas: el stock rota entre reservas que no pueden pagarse; circuit breaker y pausa de venta por evento quedan documentados.
