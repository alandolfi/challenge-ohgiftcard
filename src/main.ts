import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { configureApp } from './app.setup';
import { CheckoutModule } from './checkout/checkout.module';

async function bootstrap(): Promise<void> {
  // rawBody: la firma HMAC del webhook se calcula sobre los bytes recibidos, no sobre el JSON parseado.
  const app = configureApp(await NestFactory.create(CheckoutModule, { rawBody: true }));
  app.enableShutdownHooks();
  await app.listen(Number(process.env.PORT ?? 3000));
}

void bootstrap();
