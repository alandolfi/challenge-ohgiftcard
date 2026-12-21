import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { configureApp } from './app.setup';
import { CheckoutModule } from './checkout/checkout.module';

async function bootstrap(): Promise<void> {
  const app = configureApp(await NestFactory.create(CheckoutModule));
  app.enableShutdownHooks();
  await app.listen(Number(process.env.PORT ?? 3000));
}

void bootstrap();
