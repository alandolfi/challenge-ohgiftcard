import { INestApplication, ValidationPipe } from '@nestjs/common';
import { AllExceptionsFilter } from 'src/shared/infrastructure/all-exceptions.filter';

/** Configuración HTTP compartida por main.ts y los tests. */
export function configureApp(app: INestApplication): INestApplication {
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.useGlobalFilters(new AllExceptionsFilter());
  return app;
}
