import { Alert, AlertNotifier } from 'src/shared/domain/AlertNotifier';

/** Guarda las alertas en memoria para que los tests las verifiquen. */
export class InMemoryAlertNotifier implements AlertNotifier {
  readonly sent: Alert[] = [];

  async notify(alert: Alert): Promise<void> {
    this.sent.push(alert);
  }

  clear(): void {
    this.sent.length = 0;
  }
}
