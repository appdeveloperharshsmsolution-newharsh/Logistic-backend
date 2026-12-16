import { Router } from 'express';
import { insert, one, pool, rows, snake, tx, update } from '../db.js';
import { can } from '../middleware/auth.js';
import { removeDocuments } from './files.js';
import { badRequest, notFound } from './errors.js';
import { date, int, parse } from './validate.js';

/** Shared list query: ?search= &page= &limit= &sort=field or -field &from= &to= and exact-match filters (?status=a,b). */
export async function list(query, { view, search, filters = [], dateColumn, sort }) {
  const where = [];
  const params = [];
  const p = (v) => `$${params.push(v)}`;
  if (query.search) {
    const s = p(`%${String(query.search).replace(/[\\%_]/g, '\\$&')}%`);
    where.push(`(${search.map((col) => `${col} ILIKE ${s}`).join(' OR ')})`);
  }
  for (const f of filters) if (query[f]) where.push(`${snake(f)}::text = ANY(${p(String(query[f]).split(','))}::text[])`);
  if (dateColumn && query.from) where.push(`${dateColumn}::date >= ${p(date.parse(query.from))}`);
  if (dateColumn && query.to) where.push(`${dateColumn}::date <= ${p(date.parse(query.to))}`);
  const cond = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const page = int(1).parse(query.page || 1);
  const limit = int(1, 500).parse(query.limit || 50);

  let order = sort;
  if (query.sort) {
    const desc = String(query.sort).startsWith('-');
    const col = snake(String(query.sort).replace(/^-/, ''));
    const known = await pool.query('SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2', [view, col]);
    if (!known.rowCount) throw badRequest(`Cannot sort by ${query.sort}`);
    order = `${col} ${desc ? 'DESC' : 'ASC'} NULLS LAST`;
  }
  const { count } = await one(pool, `SELECT count(*) FROM ${view} ${cond}`, params);
  const data = await rows(pool, `SELECT * FROM ${view} ${cond} ORDER BY ${order}, id DESC LIMIT ${limit} OFFSET ${(page - 1) * limit}`, params);
  return { data, total: count, page, limit };
}

export const find = async (c, view, id) => {
  const row = await one(c, `SELECT * FROM ${view} WHERE id = $1`, [id]);
  if (!row) throw notFound(`${id} was not found`);
  return row;
};
export const lock = async (c, table, id) => {
  const row = await one(c, `SELECT * FROM ${table} WHERE id = $1 FOR UPDATE`, [id]);
  if (!row) throw notFound(`${id} was not found`);
  return row;
};

/**
 * Standard REST endpoints for one table. Hooks run in the same transaction as the write:
 *   before(c, data, old)  change or reject the data (old is undefined when creating)
 *   after(c, row, data, old)  side effects
 *   beforeDelete(c, row)
 */
export function crud({ table, view = table, module, schema, before, after, beforeDelete, ...listing }) {
  const r = Router();
  r.get('/', can(module, 'view'), async (req, res) => res.json(await list(req.query, { view, ...listing })));
  r.get('/:id', can(module, 'view'), async (req, res) => res.json(await find(pool, view, req.params.id)));

  r.post('/', can(module, 'create'), async (req, res) => {
    const data = parse(schema, req.body);
    const id = await tx(async (c) => {
      const values = { ...data };
      await before?.(c, values);
      const row = await insert(c, table, values);
      await after?.(c, row, data);
      return row.id;
    });
    res.status(201).json(await find(pool, view, id));
  });

  const save = async (req, res) => {
    const data = parse(schema, req.body, { updating: true });
    await tx(async (c) => {
      const old = await lock(c, table, req.params.id);
      const values = { ...data };
      await before?.(c, values, old);
      const row = await update(c, table, old.id, values);
      await after?.(c, row, data, old);
    });
    res.json(await find(pool, view, req.params.id));
  };
  r.put('/:id', can(module, 'edit'), save);
  r.patch('/:id', can(module, 'edit'), save);

  r.delete('/:id', can(module, 'delete'), async (req, res) => {
    const cleanup = await tx(async (c) => {
      const row = await lock(c, table, req.params.id);
      await beforeDelete?.(c, row);
      await c.query(`DELETE FROM ${table} WHERE id = $1`, [row.id]);
      return removeDocuments(c, table, row.id);
    });
    await cleanup();
    res.status(204).end();
  });
  return r;
}
