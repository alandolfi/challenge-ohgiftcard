import { INestApplication, ValidationPipe } from '@nestjs/common';
import { DomainErrorFilter } from './checkout/infrastructure/http/domain-error.filter';

/** Configuración HTTP compartida por main.ts y los tests. */
export function configureApp(app: INestApplication): INestApplication {
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.useGlobalFilters(new DomainErrorFilter());
  return app;
}
