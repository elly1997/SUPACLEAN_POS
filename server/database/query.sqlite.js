'use strict';

const sqlite = require('./init');

function normalizeSql(sql) {
  return sql
    .replace(/::\s*(?:int(?:eger)?|bigint|smallint|numeric|decimal|text|date|timestamp(?:\s+with(?:out)?\s+time\s+zone)?|boolean|jsonb?)\b/gi, '')
    .replace(/\bto_char\s*\(\s*([^,()]+)\s*,\s*'YYYY-MM-DD HH24:MI:SS'\s*\)/gi, (_, value) =>
      `strftime('%Y-%m-%d %H:%M:%S', ${value.trim()})`
    )
    .replace(/\bto_char\s*\(\s*([^,()]+)\s*,\s*'YYYY-MM'\s*\)/gi, (_, value) =>
      `strftime('%Y-%m', ${value.trim()})`
    )
    .replace(/\bILIKE\b/gi, 'LIKE')
    .replace(/\bBOOL_AND\s*\(/gi, 'MIN(')
    .replace(/\bFOR\s+UPDATE(?:\s+OF\s+[\w.]+)?/gi, '')
    .replace(/\bNOW\(\)/gi, 'CURRENT_TIMESTAMP')
    .replace(
      /(\bCURRENT_TIMESTAMP|\$\d+|\?|\b[\w.]+)\s*([+-])\s*INTERVAL\s*'(\d+)\s+(seconds?|minutes?|hours?|days?|weeks?|months?|years?)'/gi,
      (_, value, operator, amount, unit) =>
        `datetime(${value}, '${operator}${amount} ${unit.toLowerCase()}')`
    )
    .replace(/\bGREATEST\s*\(/gi, 'MAX(')
    .replace(
      /CAST\s*\(\s*EXTRACT\s*\(\s*EPOCH\s+FROM\s*\(CURRENT_TIMESTAMP\s*-\s*([\w.]+)\)\)\s*\/\s*3600\s+AS\s+INTEGER\s*\)/gi,
      "CAST((julianday('now') - julianday($1)) * 24 AS INTEGER)"
    );
}

function convertQuery(sql, params = []) {
  let paramIndex = 1;
  return {
    query: sql.replace(/\?/g, () => `$${paramIndex++}`),
    params,
  };
}

function all(sql, params = []) {
  return new Promise((resolve, reject) => {
    sqlite.all(normalizeSql(sql), params, (error, rows) => {
      if (error) reject(error);
      else resolve(rows || []);
    });
  });
}

function get(sql, params = []) {
  return new Promise((resolve, reject) => {
    sqlite.get(normalizeSql(sql), params, (error, row) => {
      if (error) reject(error);
      else resolve(row || null);
    });
  });
}

async function run(sql, params = []) {
  const statement = normalizeSql(sql);
  if (/\bRETURNING\b/i.test(sql)) {
    const rows = await all(statement, params);
    return {
      lastID: rows[0]?.id ?? null,
      changes: rows.length,
      row: rows[0] || null,
    };
  }

  return new Promise((resolve, reject) => {
    sqlite.run(statement, params, function (error) {
      if (error) reject(error);
      else resolve({ lastID: this.lastID, changes: this.changes, row: null });
    });
  });
}

async function query(sql, params = []) {
  if (/^\s*(SELECT|WITH|PRAGMA|EXPLAIN)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
    const rows = await all(sql, params);
    return { rows, rowCount: rows.length };
  }

  const result = await run(sql, params);
  return { rows: result.row ? [result.row] : [], rowCount: result.changes };
}

const pool = {
  async connect() {
    return {
      query,
      release() {},
    };
  },
  end() {
    return new Promise((resolve, reject) => {
      sqlite.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  },
};

/** Local development only: one shared connection, so this does not roll back on failure. */
const withTransaction = (fn) => fn({ all, get, run });

module.exports = {
  all,
  get,
  run,
  query,
  withTransaction,
  getPool: () => pool,
  convertQuery,
  pool,
};
