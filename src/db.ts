import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { Pool, PoolClient, QueryResultRow, types } from 'pg';

// BIGINT stays a string (pg's default); NUMERIC too, so money never becomes a float.
types.setTypeParser(types.builtins.TIMESTAMPTZ, (v) => new Date(v).toISOString());

@Injectable()
export class Db implements OnApplicationShutdown {
  readonly pool: Pool;

  constructor(readonly url: string) {
    this.pool = new Pool({ connectionString: url, max: 10, connectionTimeoutMillis: 5000, statement_timeout: 15000 });
    this.pool.on('error', (err) => console.error(JSON.stringify({ level: 'error', msg: 'idle pg client', error: err.message })));
  }

  async query<T extends QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> {
    return (await this.pool.query<T>(sql, params)).rows;
  }

  async one<T extends QueryResultRow>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    return (await this.query<T>(sql, params))[0];
  }

  async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (err) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  }

  // Runs after the HTTP server has closed, so requests in progress can still finish.
  async onApplicationShutdown() {
    await this.pool.end();
  }
}

export const isUniqueViolation = (err: unknown): boolean => (err as { code?: string })?.code === '23505';
