import fs from 'fs';
import path from 'path';
import { Pool, PoolClient } from 'pg';
import { config } from '../config/env';
import { getDbPool, initDb, closeDb } from './db';

export const MIGRATION_LOCK_ID = 74213904;

export interface Migration {
  version: string;
  name: string;
  execute: (client: PoolClient) => Promise<void>;
}

/**
 * Migration registry
 */
export const MIGRATIONS: Migration[] = [
  {
    version: '001',
    name: 'initial_schema',
    execute: async (client: PoolClient) => {
      // Find schema.sql across source or compiled dist paths
      const candidates = [
        path.join(__dirname, 'schema.sql'),
        path.join(__dirname, '../../src/db/schema.sql'),
        path.join(process.cwd(), 'src/db/schema.sql'),
        path.join(process.cwd(), 'dist/db/schema.sql'),
      ];

      const schemaPath = candidates.find((p) => fs.existsSync(p));
      if (!schemaPath) {
        throw new Error(`[Migration Error] schema.sql not found in paths: ${candidates.join(', ')}`);
      }

      const sql = fs.readFileSync(schemaPath, 'utf8');
      await client.query(sql);
    },
  },
];

/**
 * Executes database migrations transactionally under a PostgreSQL advisory lock.
 * Ensures safe single-runner execution across distributed API or worker replicas.
 */
export async function runMigrations(
  existingClient?: PoolClient
): Promise<{ applied: string[]; skipped: string[] }> {
  let client = existingClient;
  let shouldRelease = false;

  if (!client) {
    let pool = getDbPool();
    if (!pool) {
      await initDb();
      pool = getDbPool();
    }
    if (!pool) {
      throw new Error('[Migration Error] Database connection pool could not be initialized.');
    }
    client = await pool.connect();
    shouldRelease = true;
  }

  const applied: string[] = [];
  const skipped: string[] = [];

  try {
    // 1. Acquire advisory lock to prevent concurrent migrations across multiple replicas
    console.log('[Migrator] Acquiring PostgreSQL advisory lock...');
    await client.query('SELECT pg_advisory_lock($1);', [MIGRATION_LOCK_ID]);
    console.log('[Migrator] Advisory lock acquired successfully.');

    // 2. Ensure schema_migrations table exists
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version VARCHAR(100) PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        applied_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
    `);

    // 3. Query already applied migrations
    const res = await client.query('SELECT version FROM schema_migrations;');
    const appliedVersions = new Set<string>(res.rows.map((r) => r.version));

    // 4. Run pending migrations in order
    for (const migration of MIGRATIONS) {
      if (appliedVersions.has(migration.version)) {
        skipped.push(migration.version);
        continue;
      }

      console.log(`[Migrator] Applying migration ${migration.version}: ${migration.name}...`);
      await client.query('BEGIN;');
      try {
        await migration.execute(client);
        await client.query(
          'INSERT INTO schema_migrations (version, name, applied_at) VALUES ($1, $2, NOW());',
          [migration.version, migration.name]
        );
        await client.query('COMMIT;');
        applied.push(migration.version);
        console.log(`[Migrator] Successfully applied migration ${migration.version}`);
      } catch (migErr: any) {
        await client.query('ROLLBACK;');
        console.error(`[Migrator Error] Migration ${migration.version} failed:`, migErr.message);
        throw migErr;
      }
    }

    console.log(`[Migrator] Done. Applied: ${applied.length}, Skipped: ${skipped.length}`);
    return { applied, skipped };
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock($1);', [MIGRATION_LOCK_ID]);
      console.log('[Migrator] Advisory lock released.');
    } catch (err: any) {
      console.warn('[Migrator Warning] Error releasing advisory lock:', err.message);
    }

    if (shouldRelease && client) {
      client.release();
    }
  }
}

// Standalone runner
if (require.main === module || process.argv[1]?.endsWith('migrator.ts') || process.argv[1]?.endsWith('migrator.js')) {
  runMigrations()
    .then((result) => {
      console.log('[Migrator] Migration process finished cleanly:', result);
      closeDb().then(() => process.exit(0));
    })
    .catch((err) => {
      console.error('[Migrator Fatal Error]:', err);
      closeDb().then(() => process.exit(1));
    });
}
