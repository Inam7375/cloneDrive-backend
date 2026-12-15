import './load-env.js';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import { configureApp } from './app.setup.js';
import { loadConfig } from './config.js';

const config = loadConfig(); // fail fast on a bad environment, before anything listens
const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true }); // raw body: payment webhook signatures
if (config.TRUST_PROXY) app.set('trust proxy', config.TRUST_PROXY);
configureApp(app);
await app.listen(config.PORT);
