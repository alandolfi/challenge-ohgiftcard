import { Alert, AlertNotifier } from '../../application/ports/alert-notifier';

/**
 * Adaptador de producción de esta simulación: una línea JSON por alerta en stderr, para que la
 * levante el agregador de logs (en un entorno real: PagerDuty/Slack, plan §10).
 */
export class LogAlertNotifier implements AlertNotifier {
  constructor(private readonly write: (line: string) => void = (line) => process.stderr.write(`${line}\n`)) {}

  async notify(alert: Alert): Promise<void> {
    this.write(JSON.stringify({ type: 'alert', at: new Date().toISOString(), ...alert }));
  }
}
