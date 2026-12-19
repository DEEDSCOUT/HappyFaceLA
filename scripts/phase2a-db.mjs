// Local-only SQLite simulation of the D1 calls used by the intake adapters.
// Never reads an application profile, a Wrangler config or a database on disk.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

export function createDb() {
  const sql = new DatabaseSync(':memory:');
  sql.exec('PRAGMA foreign_keys=ON;');
  sql.exec(readFileSync(new URL('../migrations/d1/0007_phase2a_intake.sql', import.meta.url), 'utf8'));
  function prepare(query, args = []) {
    const stmt = sql.prepare(query);
    return {
      bind: (...params) => prepare(query, params),
      async first(column) {
        const row = stmt.get(...args);
        return (column ? row?.[column] : row) ?? null;
      },
      async all() {
        const results = stmt.all(...args);
        return {success:true,results,meta:{changes:Number(sql.prepare('SELECT changes() n').get().n)}};
      },
      async run() {
        const result = stmt.run(...args);
        return {success:true,results:[],meta:{changes:Number(result.changes),last_row_id:Number(result.lastInsertRowid)}};
      }
    };
  }
  return {
    sql, prepare,
    async batch(items) {
      sql.exec('BEGIN');
      try {
        const results = [];
        for (const item of items) results.push(await item.all());
        sql.exec('COMMIT');
        return results;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    }
  };
}
