import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { configureApp } from './app.setup.js';
import { loadConfig } from './config.js';

const config = loadConfig(); // fail fast on a bad environment, before anything listens
const app = await NestFactory.create(AppModule, { rawBody: true }); // raw body: payment webhook signatures
configureApp(app);
await app.listen(config.PORT);
