import { BadRequestException, UnauthorizedException } from '@nestjs/common';

/**
 * Supuesto: la autenticación ya existe aguas arriba (gateway/BFF) y nos entrega el usuario
 * resuelto. En esta simulación llega en el header `x-user-id`.
 */
export function requireUserId(userId: string | undefined): string {
  if (!userId) throw new UnauthorizedException('Falta el usuario autenticado');
  return userId;
}

const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,64}$/;

/** La genera el cliente por intento de compra y la reutiliza en reintentos de red (plan §9). */
export function requireIdempotencyKey(key: string | undefined): string {
  if (!key || !IDEMPOTENCY_KEY.test(key)) {
    throw new BadRequestException('Idempotency-Key requerida: 8 a 64 caracteres [A-Za-z0-9_-]');
  }
  return key;
}
