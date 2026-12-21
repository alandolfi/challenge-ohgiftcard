# Documento de diseño — Flujo de compra de entradas

> Objetivo: 2–3 páginas. Detalle completo del razonamiento en [`plan.md`](plan.md); decisiones en [`adr/`](adr/README.md).

## 1. Resumen

_Pendiente (T7): el problema, las 4 restricciones y la idea central de la solución en un párrafo._

## 2. Flujo de compra

_Pendiente (T7): reservar → iniciar pago → webhook/reconciliador → outbox → emisión. Diagrama de secuencia._

## 3. Estados de la compra

_Pendiente (T7): diagrama `RESERVED → PAYMENT_PENDING → PAID → ISSUED` y ramas `EXPIRED` / `REFUND_PENDING` / `REFUNDED`; quién dispara cada transición._

## 4. Manejo de fallas

_Pendiente (T7): webhook duplicado/tardío/ausente, pasarela caída, pago tardío, servicio QR lento o caído, caída del proceso._

## 5. Seguridad y abuso

_Pendiente (T7): bots y reventa, acaparamiento de stock, webhook falsificado, manipulación de monto, dos dispositivos._

## 6. Cómo escala (×50 durante 15 min)

_Pendiente (T7): fila caliente del sector, sala de espera, lecturas a caché/réplica, emisión asíncrona._

## 7. Supuestos y limitaciones

_Pendiente (T7)._
