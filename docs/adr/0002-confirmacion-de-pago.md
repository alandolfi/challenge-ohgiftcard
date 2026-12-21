# ADR 0002 — Confirmación del pago

- **Estado:** aceptada
- **Decisión (resumen):** webhook firmado + re-consulta del pago a la pasarela + reconciliador por referencia; el redirect nunca confirma.

## Contexto

- Pasarela: "Confirma el pago por webhook a un endpoint público de la plataforma y, al terminar el pago, redirige a la persona de vuelta al sitio. **El webhook puede llegar tarde, duplicado o no llegar nunca.**" También permite "consultar un pago por id o por esa referencia".
- Restricción 2: "Nunca se cobra a alguien sin que termine con sus entradas emitidas o con la devolución del dinero." Un pago aprobado que nunca registramos la viola.
- Contexto de abuso: hay incentivo "para conseguir entradas sin pagarlas". El endpoint del webhook es público.

## Alternativas consideradas

1. Webhook firmado + re-consulta + reconciliador.
2. Solo webhook, confiando en su payload.
3. Confirmar con el redirect del navegador.
4. Solo polling a la pasarela, sin webhook.

## Decisión

Alternativa 1. `POST /webhooks/payments`:

1. verifica firma HMAC (inválida → 401 + alerta `WEBHOOK_INVALID_SIGNATURE`);
2. **re-consulta el pago por id** a la pasarela y usa esa respuesta, no el payload; si la pasarela no responde → 5xx para que reintente;
3. en una transacción registra el evento en `payment_inbox` (solo auditoría) y aplica la **lógica única de pago aprobado** (valida monto y referencia; transición condicional `UPDATE ... WHERE status = <from>`; encola la emisión con `outbox.dedupe_key`).

Un **reconciliador** consulta la pasarela por referencia, solo para compras con pago iniciado, y aplica la misma lógica. El **redirect nunca confirma**: el front hace polling de `GET /purchases/:id`.

## Por qué se descartaron las otras

2. **Solo webhook confiando en el payload:** un webhook falsificado o con monto alterado entregaría entradas sin pago real, y si el webhook no llega nunca, hay cobro sin entradas (viola la restricción 2).
3. **Redirect:** lo controla el navegador; se puede fabricar y puede no ocurrir (la persona cierra la pestaña). Es la vía directa para "conseguir entradas sin pagarlas".
4. **Solo polling:** la confirmación depende del período de consulta y, con el tráfico ×50, consultar todas las compras pendientes choca con el rate limit de la pasarela. El webhook da la confirmación inmediata; el polling queda como red de seguridad acotada (reconciliador).

## Consecuencias

- Duplicados y concurrencia entre webhook, reconciliador y expirador se resuelven con transiciones condicionales y `dedupe_key`: una transición, una emisión. `payment_inbox` no decide nada.
- Cada webhook cuesta una llamada extra a la pasarela; si está caída, el webhook falla y se reintenta.
- Supuesto: la pasarela firma con HMAC (plan §13).
- Limitación §15.5: el reconciliador solo mira compras con pago iniciado y `EXPIRED` recientes; un pago aprobado días después depende del webhook tardío y la política de ADR 0003 lo reembolsa.
