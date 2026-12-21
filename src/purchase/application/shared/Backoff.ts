/**
 * Espera antes del intento `attempt + 1`, después de `attempt` intentos fallidos (S18): exponencial
 * (base · 2^(attempt-1)) con jitter de ±20% para que los reintentos de muchos mensajes no se
 * sincronicen, y nunca más que `maxMs` entre intentos.
 */
export function backoffDelayMs(attempt: number, baseMs: number, maxMs: number, random: () => number = Math.random): number {
  const exponential = baseMs * 2 ** Math.min(Math.max(attempt - 1, 0), 30);
  const jittered = exponential * (0.8 + 0.4 * random());
  return Math.round(Math.min(jittered, maxMs));
}
