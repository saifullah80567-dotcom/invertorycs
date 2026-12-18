import { neonConfig, Pool, types } from '@neondatabase/serverless';
import ws from 'ws';

neonConfig.webSocketConstructor = globalThis.WebSocket || ws;

types.setTypeParser(20, value => {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new Error('Database integer is outside the safe range');
  return number;
});
types.setTypeParser(1700, value => {
  const number = Number(value);
  if (!Number.isFinite(number)) throw new Error('Database numeric is invalid');
  return number;
});

let pool;
function getPool() {
  if (pool) return pool;
  const connectionString = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (!connectionString) throw new Error('Neon database connection is not configured');
  pool = new Pool({ connectionString, max: 10, idleTimeoutMillis: 10000, connectionTimeoutMillis: 10000 });
  return pool;
}

export function compile(sql, values = [], previousChanges = 0) {
  let statement = String(sql).trim().replace(/;$/, '');
  const parameters = [...values];

  if (/^INSERT OR IGNORE INTO\b/i.test(statement)) {
    statement = statement.replace(/^INSERT OR IGNORE INTO\b/i, 'INSERT INTO');
    if (!/\bON CONFLICT\b/i.test(statement)) statement += ' ON CONFLICT DO NOTHING';
  }

  if (/^INSERT OR REPLACE INTO invoice_profile\b/i.test(statement)) {
    statement = statement.replace(
      /^INSERT OR REPLACE INTO invoice_profile\s*\(id,address,phone,whatsapp,email,website\)\s*VALUES\s*\(1,\?,\?,\?,\?,\?\)/i,
      'INSERT INTO invoice_profile(id,address,phone,whatsapp,email,website) VALUES(1,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET address=EXCLUDED.address,phone=EXCLUDED.phone,whatsapp=EXCLUDED.whatsapp,email=EXCLUDED.email,website=EXCLUDED.website',
    );
  }

  // SQLite's scalar MAX(a, b) has PostgreSQL's GREATEST(a, b) equivalent.
  statement = statement.replace(/\bMAX\s*\(\s*line_sequence\s*,\s*\?\s*\)/gi, 'GREATEST(line_sequence,?)');

  statement = statement.replace(/\b([a-z_][a-z0-9_.]*)\s*=\s*\?\s+COLLATE\s+NOCASE\b/gi, 'LOWER($1)=LOWER(?)');
  statement = statement.replace(/\b([a-z_][a-z0-9_.]*)\s+COLLATE\s+NOCASE\b/gi, 'LOWER($1)');

  if (/\bpartner_income_days\b/i.test(statement)) {
    statement = statement.replace(/\bday\b/gi, '"day"');
  }

  let index = 0;
  statement = statement.replace(/\?/g, () => `$${++index}`);
  if (/\bchanges\(\)/i.test(statement)) {
    statement = statement.replace(/\bchanges\(\)/gi, () => {
      parameters.push(previousChanges);
      return `$${++index}`;
    });
  }
  return { text: statement, values: parameters };
}

function boundStatement(sql, values = []) {
  return {
    sql,
    values,
    async all() {
      const result = await getPool().query(compile(sql, values));
      return { results: result.rows, success: true, meta: { changes: result.rowCount || 0 } };
    },
    async first(column) {
      const result = await getPool().query(compile(sql, values));
      const row = result.rows[0] || null;
      return column && row ? row[column] : row;
    },
    async run() {
      const result = await getPool().query(compile(sql, values));
      return {
        success: true,
        meta: { changes: result.rowCount || 0, last_row_id: result.rows.at(-1)?.id ?? null },
      };
    },
  };
}

export function createD1Adapter() {
  return {
    prepare(sql) {
      return Object.assign(boundStatement(sql), {
        bind: (...values) => boundStatement(sql, values),
      });
    },
    async batch(statements) {
      const client = await getPool().connect();
      const results = [];
      let previousChanges = 0;
      try {
        await client.query('BEGIN');
        for (const statement of statements) {
          const compiled = compile(statement.sql, statement.values, previousChanges);
          const result = await client.query(compiled.text, compiled.values);
          previousChanges = result.rowCount || 0;
          results.push({
            results: result.rows,
            success: true,
            meta: { changes: previousChanges, last_row_id: result.rows.at(-1)?.id ?? null },
          });
        }
        await client.query('COMMIT');
        return results;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
  };
}
