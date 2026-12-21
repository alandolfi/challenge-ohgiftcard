# Registro de decisiones (ADRs)

| # | Decisión | Resumen |
|---|---|---|
| [0001](0001-control-de-stock.md) | Control de stock por sector | Decremento atómico condicional |
| [0002](0002-confirmacion-de-pago.md) | Confirmación del pago | Webhook firmado + re-consulta + reconciliador |
| [0003](0003-pago-tardio-y-retencion.md) | Ventana de pago y pago tardío | `PAYMENT_PENDING`, tope 15 min, re-reserva condicionada |
| [0004](0004-falla-de-emision.md) | Emisión y sus fallas | Outbox, reintentos 6 h, reembolso solo con no-emisión confirmada |
| [0005](0005-sql-directo-con-pg.md) | Acceso a datos | `pg` con SQL explícito detrás de puertos atómicos |
| [0006](0006-cqrs-liviano.md) | Lectura vs escritura | CQRS liviano con `@nestjs/cqrs` |
