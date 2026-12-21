import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { configureApp } from 'src/app.setup';
import { PurchaseJobsScheduler } from 'src/purchase/infrastructure/jobs/PurchaseJobsScheduler';
import { PurchaseModule } from 'src/purchase/infrastructure/purchase.module';

async function bootstrap(): Promise<void> {
  // rawBody: la firma HMAC del webhook se calcula sobre los bytes recibidos, no sobre el JSON parseado.
  const app = configureApp(await NestFactory.create(PurchaseModule, { rawBody: true }));
  app.enableShutdownHooks();
  await app.listen(Number(process.env.PORT ?? 3000));
  // Expirador, reconciliador y worker de outbox: solo al arrancar la app (en tests se disparan a mano).
  app.get(PurchaseJobsScheduler).start();
}

void bootstrap();
