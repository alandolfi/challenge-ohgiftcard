import { createHmac, timingSafeEqual } from 'node:crypto';

export const PAYMENT_WEBHOOK_SECRET = Symbol('PAYMENT_WEBHOOK_SECRET');

/** Solo para desarrollo local: en un entorno real `PAYMENT_WEBHOOK_SECRET` es obligatorio. */
export const DEV_WEBHOOK_SECRET = 'dev-webhook-secret';

/** HMAC-SHA256 en hex del body CRUDO (re-serializar el JSON cambiaría los bytes firmados). */
export function signWebhookBody(secret: string, rawBody: string | Buffer): string {
  return createHmac('sha256', secret).update(rawBody).digest('hex');
}

/** Comparación en tiempo constante: no filtra cuántos caracteres de la firma coinciden. */
export function isValidWebhookSignature(secret: string, rawBody: Buffer | undefined, signature: string | undefined): boolean {
  if (!rawBody || !signature || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  const expected = Buffer.from(signWebhookBody(secret, rawBody), 'hex');
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}
