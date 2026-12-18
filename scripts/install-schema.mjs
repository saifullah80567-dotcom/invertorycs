import { readFile } from 'node:fs/promises';
import { neonConfig, Pool } from '@neondatabase/serverless';
import ws from 'ws';

neonConfig.webSocketConstructor = globalThis.WebSocket || ws;
const pool = new Pool({ connectionString: process.env.DATABASE_URL || process.env.POSTGRES_URL, max: 2 });
const client = await pool.connect();
try {
  const existing = await client.query("SELECT count(*)::int AS count FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'");
  if (existing.rows[0].count && process.env.RESET_PREVIEW_SCHEMA !== '1') {
    throw new Error('Target database is not empty; refusing to replace its schema.');
  }
  await client.query('BEGIN');
  if (existing.rows[0].count) {
    await client.query('DROP SCHEMA public CASCADE');
    await client.query('CREATE SCHEMA public');
  }
  const tables = await readFile(new URL('../db/schema-tables.sql', import.meta.url), 'utf8');
  for (const statement of tables.split(';').map(part => part.trim()).filter(Boolean)) {
    try { await client.query(statement); }
    catch (error) { throw new Error(`${error.message}; statement: ${statement.slice(0, 220)}`); }
  }
  const indexText = await readFile(new URL('../db/schema-indexes.sql', import.meta.url), 'utf8');
  const indexStatements = indexText.split(';').map(part => part.trim()).filter(Boolean);
  for (const statement of indexStatements) await client.query(statement);
  const triggerText = await readFile(new URL('../db/triggers.sql', import.meta.url), 'utf8');
  const triggerStatements = triggerText.split(/(?=^(?:CREATE OR REPLACE FUNCTION|CREATE TRIGGER|DO \$\$|CREATE OR REPLACE VIEW)\b)/m).map(part => part.trim()).filter(Boolean);
  for (const statement of triggerStatements) {
    try { await client.query(statement); }
    catch (error) { throw new Error(`${error.message}; statement: ${statement.slice(0, 220)}`); }
  }
  await client.query('COMMIT');
  const verification = await client.query("SELECT count(*)::int AS count FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'");
  console.log(JSON.stringify({ tables: verification.rows[0].count, indexes: indexStatements.length, triggerStatements: triggerStatements.length, triggers: 'installed' }));
} catch (error) {
  try { await client.query('ROLLBACK'); } catch {}
  console.error(error.message);
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}
