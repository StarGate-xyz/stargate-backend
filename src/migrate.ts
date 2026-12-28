import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';

/** Applies db/migrations in order, each once, each in its own transaction. */
export async function migrate(url: string, dir = join(__dirname, '..', 'db', 'migrations')): Promise<string[]> {
  const db = new Client({ connectionString: url });
  await db.connect();
  const applied: string[] = [];
  try {
    await db.query('SELECT pg_advisory_lock(727001)');
    await db.query('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
    const done = new Set((await db.query<{ name: string }>('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    for (const name of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      if (done.has(name)) continue;
      await db.query('BEGIN');
      try {
        await db.query(readFileSync(join(dir, name), 'utf8'));
        await db.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
        await db.query('COMMIT');
      } catch (err) {
        await db.query('ROLLBACK');
        throw err;
      }
      applied.push(name);
    }
    return applied;
  } finally {
    await db.end();
  }
}

if (require.main === module) {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  migrate(url).then(
    (names) => console.log(JSON.stringify({ level: 'info', msg: 'migrations applied', names })),
    (err: Error) => {
      console.error(JSON.stringify({ level: 'error', msg: 'migration failed', error: err.message }));
      process.exit(1);
    },
  );
}
