import { Inject, Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { CommandBus } from '@nestjs/cqrs';
import { ExpireReservationsCommand } from '../../application/commands/expire-reservations/expire-reservations.command';
import { ProcessOutboxCommand } from '../../application/commands/process-outbox/process-outbox.command';
import { ReconcilePaymentsCommand } from '../../application/commands/reconcile-payments/reconcile-payments.command';
import { positiveInt } from '../../application/jobs-config';

export interface CheckoutSchedulerConfig {
  expirerIntervalMs: number;
  reconcilerIntervalMs: number;
  outboxIntervalMs: number;
}

export const CHECKOUT_SCHEDULER_CONFIG = Symbol('CheckoutSchedulerConfig');

export function checkoutSchedulerConfigFromEnv(env: NodeJS.ProcessEnv = process.env): CheckoutSchedulerConfig {
  return {
    expirerIntervalMs: positiveInt(env.EXPIRER_INTERVAL_MS, 15_000),
    reconcilerIntervalMs: positiveInt(env.RECONCILER_INTERVAL_MS, 60_000),
    outboxIntervalMs: positiveInt(env.OUTBOX_INTERVAL_MS, 5_000),
  };
}

/**
 * Scheduler mínimo de los jobs: setInterval que despacha los commands por el CommandBus.
 * Solo arranca si main.ts llama a start(); los tests nunca lo hacen (disparan los commands a mano
 * con el reloj falso). Una corrida no se superpone con la anterior del mismo job; correr varias
 * instancias en paralelo es seguro (transiciones condicionales), solo gasta consultas de más.
 */
@Injectable()
export class CheckoutJobsScheduler implements OnApplicationShutdown {
  private readonly logger = new Logger(CheckoutJobsScheduler.name);
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly running = new Set<string>();

  constructor(
    private readonly commandBus: CommandBus,
    @Inject(CHECKOUT_SCHEDULER_CONFIG) private readonly config: CheckoutSchedulerConfig,
  ) {}

  start(): void {
    if (this.timers.length > 0) return;
    this.every('expire-reservations', this.config.expirerIntervalMs, () => new ExpireReservationsCommand());
    this.every('reconcile-payments', this.config.reconcilerIntervalMs, () => new ReconcilePaymentsCommand());
    this.every('process-outbox', this.config.outboxIntervalMs, () => new ProcessOutboxCommand());
  }

  stop(): void {
    for (const timer of this.timers.splice(0)) clearInterval(timer);
  }

  onApplicationShutdown(): void {
    this.stop();
  }

  private every(name: string, intervalMs: number, command: () => object): void {
    this.timers.push(setInterval(() => void this.tick(name, command), intervalMs));
  }

  private async tick(name: string, command: () => object): Promise<void> {
    if (this.running.has(name)) return;
    this.running.add(name);
    try {
      const result = await this.commandBus.execute(command());
      this.logger.debug(`${name}: ${JSON.stringify(result)}`);
    } catch (error) {
      this.logger.error(`${name} failed: ${(error as Error).message}`);
    } finally {
      this.running.delete(name);
    }
  }
}
