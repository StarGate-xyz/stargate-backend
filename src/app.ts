import { ConsoleLogger, Controller, Get, Inject, Module, RequestMethod } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { SkipThrottle, ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import cookieParser from 'cookie-parser';
import type { NextFunction, Request, Response } from 'express';
import helmet from 'helmet';
import { AuthController, AuthGuard, COOKIE } from './auth';
import { CheckoutController, StatusFeed } from './checkout';
import { Config, CONFIG } from './config';
import { Db } from './db';
import { ApiError, ErrorFilter } from './errors';
import { Invoices, InvoicesController } from './invoices';
import { JobLinkController, Jobs, JobsController } from './jobs';
import { throttlers } from './limits';
import { LockContract } from './lock';
import { ApiKeysController, MerchantsController } from './merchants';
import { Stellar } from './stellar';
import { WebhooksController, WebhookWorker } from './webhooks';

@Controller('health')
@SkipThrottle({ default: true })
export class HealthController {
  constructor(@Inject(Db) private readonly db: Db) {}

  @Get()
  async health() {
    try {
      const r = await this.db.one<{ caught_up_to: string | null; lag: number | null }>(
        `SELECT s.caught_up_to, extract(epoch FROM now() - s.caught_up_to)::int AS lag
         FROM (SELECT 1) one LEFT JOIN reconciler_state s ON s.id = 1`);
      return { status: 'ok', database: 'ok', reconciler: { caught_up_to: r?.caught_up_to ?? null, lag_seconds: r?.lag ?? null } };
    } catch {
      throw new ApiError(503, 'DATABASE_UNAVAILABLE', 'The database is not reachable.');
    }
  }
}

export async function createApp(config: Config): Promise<NestExpressApplication> {
  @Module({
    imports: [ThrottlerModule.forRoot(throttlers)],
    controllers: [
      HealthController, AuthController, MerchantsController, ApiKeysController, InvoicesController, CheckoutController, WebhooksController,
      JobsController, JobLinkController,
    ],
    providers: [
      { provide: CONFIG, useValue: config },
      { provide: Db, useFactory: () => new Db(config.DATABASE_URL) },
      { provide: APP_GUARD, useClass: ThrottlerGuard },
      AuthGuard, Stellar, Invoices, StatusFeed, WebhookWorker, LockContract, Jobs,
    ],
  })
  class AppModule {}

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: new ConsoleLogger({ json: config.NODE_ENV === 'production', logLevels: config.NODE_ENV === 'test' ? ['fatal'] : ['log', 'warn', 'error', 'fatal'] }),
  });
  app.set('trust proxy', config.TRUST_PROXY_HOPS);
  app.use(helmet());
  app.use(cookieParser());
  app.useBodyParser('json', { limit: '32kb' });
  app.use(originCheck(new URL(config.APP_URL).origin));
  app.useGlobalFilters(new ErrorFilter());
  app.setGlobalPrefix('api/v1', { exclude: [{ path: 'health', method: RequestMethod.GET }] });
  app.enableShutdownHooks();
  return app;
}

/** CSRF: a browser can only change things from our own web app. No CORS headers are sent at all. */
function originCheck(allowed: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    const origin = req.headers.origin;
    const usesCookie = !!(req.cookies as Record<string, unknown>)?.[COOKIE] && !req.headers.authorization;
    if (origin ? origin === allowed : !usesCookie) return next();
    res.status(403).json({ error: { code: 'ORIGIN_NOT_ALLOWED', message: 'This request came from an unexpected site.' } });
  };
}
