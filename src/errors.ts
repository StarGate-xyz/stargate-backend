import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger, PipeTransform } from '@nestjs/common';
import type { Response } from 'express';
import type { ZodType } from 'zod';

export class ApiError extends HttpException {
  constructor(status: number, readonly code: string, message: string) {
    super(message, status);
  }
}

export const notFound = (what: string) =>
  new ApiError(404, `${what.toUpperCase().replace(/ /g, '_')}_NOT_FOUND`, `That ${what} does not exist.`);

const CODES: Record<number, string> = {
  400: 'BAD_REQUEST', 401: 'UNAUTHENTICATED', 403: 'FORBIDDEN', 404: 'NOT_FOUND', 413: 'PAYLOAD_TOO_LARGE', 429: 'RATE_LIMITED',
};

/** One error shape for every failure. Anything unexpected is logged and hidden. */
@Catch()
export class ErrorFilter implements ExceptionFilter {
  private readonly log = new Logger('Error');

  catch(err: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    let status = 500;
    let code = 'INTERNAL';
    let message = 'Something went wrong on our side. Try again.';
    if (err instanceof ApiError) {
      ({ code, message } = err);
      status = err.getStatus();
    } else {
      // Nest's own exceptions, and body-parser errors (which carry a status).
      const s = err instanceof HttpException ? err.getStatus() : (err as { status?: number })?.status;
      if (s && s >= 400 && s < 500) {
        status = s;
        code = CODES[s] ?? 'BAD_REQUEST';
        message = s === 429 ? 'Too many requests. Wait a minute and try again.' : s === 404 ? 'Not found.' : 'The request could not be processed.';
      } else {
        this.log.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
      }
    }
    if (res.headersSent) {
      res.end();
      return;
    }
    res.status(status).json({ error: { code, message } });
  }
}

export class Zod<T> implements PipeTransform<unknown, T> {
  constructor(private readonly schema: ZodType<T>) {}

  transform(value: unknown): T {
    const r = this.schema.safeParse(value ?? {});
    if (r.success) return r.data;
    const i = r.error.issues[0]!;
    throw new ApiError(400, 'VALIDATION_FAILED', i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message);
  }
}
