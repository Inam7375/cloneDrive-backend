import { StandardSchemaValidationPipe, type INestApplication } from '@nestjs/common';
import helmet from 'helmet';

/** Shared by main.ts and the e2e tests, so tests run the same pipes and headers as production. */
export function configureApp(app: INestApplication) {
  app.use(helmet());
  app.useGlobalPipes(new StandardSchemaValidationPipe());
  app.enableShutdownHooks();
  // No CORS: the mobile apps don't need it, and the web dashboard reaches the API through its own origin (a proxy).
}
