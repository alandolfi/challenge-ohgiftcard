/** Configuración del webhook de pagos. Clase: token de inyección de Nest (sin Symbol). */
export class PaymentWebhookConfig {
  constructor(readonly secret: string) {}
}

/** Solo para desarrollo local: en un entorno real `PAYMENT_WEBHOOK_SECRET` es obligatorio. */
export const DEV_WEBHOOK_SECRET = 'dev-webhook-secret';

/**
 * Secreto del webhook desde el entorno. Un valor vacío cuenta como ausente (`||`): firmar con la
 * clave "" sería trivial de falsificar. En producción no se arranca sin secreto: un default conocido
 * permitiría firmar webhooks falsos.
 */
export function webhookSecretFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  const secret = env.PAYMENT_WEBHOOK_SECRET || undefined;
  if (!secret && env.NODE_ENV === 'production') {
    throw new Error('PAYMENT_WEBHOOK_SECRET is required in production');
  }
  return secret || DEV_WEBHOOK_SECRET;
}

