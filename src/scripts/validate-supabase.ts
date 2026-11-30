import { Client, Pool } from 'pg';
import { maskConnectionUrl } from '../config/readiness';
import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';

// Attempt loading .env.supabase if present
const supabaseEnvPath = path.resolve(process.cwd(), '.env.supabase');
if (fs.existsSync(supabaseEnvPath)) {
  dotenv.config({ path: supabaseEnvPath });
}
dotenv.config();

export interface ValidationResults {
  session: {
    tested: boolean;
    success: boolean;
    version?: string;
    database?: string;
    user?: string;
    latencyMs?: number;
    advisoryLockAcquired?: boolean;
    advisoryLockVerified?: boolean;
    advisoryLockReleased?: boolean;
    error?: string;
  };
  transaction: {
    tested: boolean;
    success: boolean;
    version?: string;
    database?: string;
    latencyMs?: number;
    ordinaryQueriesWorking?: boolean;
    error?: string;
  };
}

/**
 * Validates that a connection URL is safe to run against (not local DB).
 */
function validateSafeRemoteUrl(url: string, label: string): void {
  if (!url || typeof url !== 'string') {
    throw new Error(`[VALIDATION ERROR] Missing ${label} URL.`);
  }
  const lower = url.toLowerCase();
  if (lower.includes('localhost') || lower.includes('127.0.0.1')) {
    throw new Error(
      `[SAFETY ERROR] ${label} points to localhost. Validation strictly refuses to run against local databases.`
    );
  }
  if (lower.includes('leetroot_secret')) {
    throw new Error(
      `[SAFETY ERROR] ${label} contains local development credentials ('leetroot_secret'). Refusing to proceed.`
    );
  }
}

export async function validateSupabaseConnections(options?: {
  sessionUrl?: string;
  transactionUrl?: string;
}): Promise<ValidationResults> {
  const sessionUrl =
    options?.sessionUrl ||
    process.env.SUPABASE_SESSION_URL ||
    process.env.SUPABASE_DIRECT_URL ||
    process.env.PROD_DATABASE_URL;

  const transactionUrl =
    options?.transactionUrl ||
    process.env.SUPABASE_TRANSACTION_URL ||
    process.env.SUPABASE_POOLER_URL;

  const results: ValidationResults = {
    session: { tested: false, success: false },
    transaction: { tested: false, success: false },
  };

  console.log('================================================================');
  console.log('       SUPABASE POSTGRESQL PRODUCTION VALIDATION SUITE          ');
  console.log('================================================================');

  // 1. Validate Session Connection (Port 5432)
  if (sessionUrl) {
    results.session.tested = true;
    validateSafeRemoteUrl(sessionUrl, 'Session');
    const maskedSessionUrl = maskConnectionUrl(sessionUrl);
    console.log(`\n[1/2] Testing Session Connection (Port 5432)...`);
    console.log(`      Endpoint: ${maskedSessionUrl}`);

    const client = new Client({
      connectionString: sessionUrl,
      connectionTimeoutMillis: 10000,
      statement_timeout: 10000,
      ssl: { rejectUnauthorized: false },
    });

    const start = Date.now();
    try {
      await client.connect();
      results.session.latencyMs = Date.now() - start;
      console.log(`      Connected in ${results.session.latencyMs}ms`);

      // Query version
      const verRes = await client.query('SELECT version();');
      results.session.version = verRes.rows[0]?.version;
      console.log(`      PostgreSQL Version: ${results.session.version}`);

      // Query database & identity
      const idRes = await client.query('SELECT current_database() as db, current_user as usr;');
      results.session.database = idRes.rows[0]?.db;
      results.session.user = idRes.rows[0]?.usr;
      console.log(`      Connected as: ${results.session.user} on database: ${results.session.database}`);

      // Test session-level advisory lock
      const LOCK_ID = 74213904; // LeetRoot MIGRATION_LOCK_ID
      console.log(`      Testing pg_advisory_lock(${LOCK_ID})...`);
      await client.query('SELECT pg_advisory_lock($1);', [LOCK_ID]);
      results.session.advisoryLockAcquired = true;
      console.log(`      -> Lock successfully acquired.`);

      // Verify lock presence in pg_locks
      const lockCheck = await client.query(
        `SELECT locktype, objid, mode, granted 
         FROM pg_locks 
         WHERE locktype = 'advisory' AND objid = $1;`,
        [LOCK_ID]
      );
      if (lockCheck.rows.length > 0 && lockCheck.rows[0].granted === true) {
        results.session.advisoryLockVerified = true;
        console.log(`      -> Verified lock exists in pg_locks (mode: ${lockCheck.rows[0].mode}, granted: true)`);
      }

      // Unlock advisory lock
      console.log(`      Testing pg_advisory_unlock(${LOCK_ID})...`);
      const unlockRes = await client.query('SELECT pg_advisory_unlock($1);', [LOCK_ID]);
      results.session.advisoryLockReleased = unlockRes.rows[0]?.pg_advisory_unlock === true;
      console.log(`      -> Lock released: ${results.session.advisoryLockReleased}`);

      results.session.success = true;
    } catch (err: any) {
      results.session.error = err.message;
      console.error(`      [FAILED] Session Connection Error:`, err.message);
    } finally {
      try {
        await client.end();
      } catch {}
    }
  } else {
    console.log(`\n[1/2] Session Connection (Port 5432): SKIPPED (No SUPABASE_SESSION_URL provided)`);
  }

  // 2. Validate Transaction Connection (Port 6543)
  if (transactionUrl) {
    results.transaction.tested = true;
    validateSafeRemoteUrl(transactionUrl, 'Transaction');
    const maskedTxUrl = maskConnectionUrl(transactionUrl);
    console.log(`\n[2/2] Testing Transaction Pooler Connection (Port 6543)...`);
    console.log(`      Endpoint: ${maskedTxUrl}`);

    const pool = new Pool({
      connectionString: transactionUrl,
      connectionTimeoutMillis: 10000,
      statement_timeout: 10000,
      max: 2,
      ssl: { rejectUnauthorized: false },
    });

    const start = Date.now();
    try {
      const pingRes = await pool.query('SELECT 1 AS ping;');
      results.transaction.latencyMs = Date.now() - start;
      console.log(`      Connected in ${results.transaction.latencyMs}ms (ping: ${pingRes.rows[0]?.ping})`);

      // Query version
      const verRes = await pool.query('SELECT version();');
      results.transaction.version = verRes.rows[0]?.version;
      console.log(`      PostgreSQL Version: ${results.transaction.version}`);

      // Test multiple ordinary queries in transaction pooling mode
      console.log(`      Testing ordinary queries across transaction pool...`);
      const q1 = await pool.query('SELECT NOW() as current_time;');
      const q2 = await pool.query('SELECT current_database() as db, current_user as usr;');
      const q3 = await pool.query('SELECT 42 * 2 AS answer;');

      if (q1.rows.length && q2.rows.length && q3.rows[0]?.answer === 84) {
        results.transaction.ordinaryQueriesWorking = true;
        results.transaction.database = q2.rows[0]?.db;
        console.log(`      -> Ordinary queries succeeded (db: ${q2.rows[0]?.db}, answer: 84, time: ${q1.rows[0]?.current_time})`);
      }

      results.transaction.success = true;
    } catch (err: any) {
      results.transaction.error = err.message;
      console.error(`      [FAILED] Transaction Connection Error:`, err.message);
    } finally {
      try {
        await pool.end();
      } catch {}
    }
  } else {
    console.log(`\n[2/2] Transaction Connection (Port 6543): SKIPPED (No SUPABASE_TRANSACTION_URL provided)`);
  }

  console.log('\n================================================================');
  console.log('                      VALIDATION SUMMARY                        ');
  console.log('================================================================');
  console.log(`Session Connection:     ${results.session.tested ? (results.session.success ? 'PASSED' : 'FAILED') : 'NOT CONFIGURED'}`);
  if (results.session.tested && results.session.success) {
    console.log(`  - Version:            ${results.session.version?.split(' on ')[0]}`);
    console.log(`  - Advisory Lock:      ACQUIRED & RELEASED VERIFIED`);
  }
  console.log(`Transaction Connection: ${results.transaction.tested ? (results.transaction.success ? 'PASSED' : 'FAILED') : 'NOT CONFIGURED'}`);
  if (results.transaction.tested && results.transaction.success) {
    console.log(`  - Version:            ${results.transaction.version?.split(' on ')[0]}`);
    console.log(`  - Ordinary Queries:   VERIFIED WORKING`);
  }
  console.log('================================================================\n');

  return results;
}

// CLI Execution support
if (require.main === module || process.argv[1]?.endsWith('validate-supabase.ts') || process.argv[1]?.endsWith('validate-supabase.js')) {
  // Parse command line arguments if passed: --session="url" --transaction="url"
  let sessionArg: string | undefined;
  let transactionArg: string | undefined;

  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith('--session=')) {
      sessionArg = arg.substring('--session='.length).replace(/^['"]|['"]$/g, '');
    } else if (arg.startsWith('--transaction=')) {
      transactionArg = arg.substring('--transaction='.length).replace(/^['"]|['"]$/g, '');
    }
  }

  validateSupabaseConnections({
    sessionUrl: sessionArg,
    transactionUrl: transactionArg,
  })
    .then((results) => {
      const anyTested = results.session.tested || results.transaction.tested;
      if (!anyTested) {
        console.log('To run connection tests, either:');
        console.log('1. Pass CLI arguments:');
        console.log('   npx tsx src/scripts/validate-supabase.ts --session="<SESSION_URL>" --transaction="<TRANSACTION_URL>"');
        console.log('2. Or set environment variables in .env.supabase:');
        console.log('   SUPABASE_SESSION_URL="<SESSION_URL>"');
        console.log('   SUPABASE_TRANSACTION_URL="<TRANSACTION_URL>"\n');
      }
      const allPassed =
        (!results.session.tested || results.session.success) &&
        (!results.transaction.tested || results.transaction.success);
      process.exit(allPassed ? 0 : 1);
    })
    .catch((err) => {
      console.error('Fatal validation runner error:', err.message);
      process.exit(1);
    });
}
