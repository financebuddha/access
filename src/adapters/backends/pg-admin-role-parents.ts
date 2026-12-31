import type { Pool } from 'pg';
import { createConfigError } from '@/shared/errors.js';
import { quoteIdent, quoteQualified } from '@/engine/schema-mapping.js';
import type { SchemaMapping } from '@/engine/schema-mapping.js';
import type { AdminRole } from '@/engine/admin-repository.js';
import type { PgQueryable } from '@/adapters/backends/pg.js';

export function buildGetRoleQuery(mapping: SchemaMapping): string {
  const r = mapping.roles;
  const q = quoteIdent;
  const qt = (table: string) => quoteQualified(mapping.schema, table);
  return `SELECT ${q(r.id)} AS id, ${q(r.name)} AS name, ${q(r.isAdmin)} AS is_admin FROM ${qt(r.table)} WHERE ${q(r.id)} = $1`;
}

export function buildListRoleParentsQuery(mapping: SchemaMapping): string {
  const r = mapping.roles;
  const rp = mapping.roleParents;
  const q = quoteIdent;
  const qt = (table: string) => quoteQualified(mapping.schema, table);
  return `
SELECT r.${q(r.id)} AS id, r.${q(r.name)} AS name, r.${q(r.isAdmin)} AS is_admin
FROM ${qt(rp.table)} rp
JOIN ${qt(r.table)} r ON r.${q(r.id)} = rp.${q(rp.parentRoleId)}
WHERE rp.${q(rp.childRoleId)} = $1
ORDER BY r.${q(r.name)}
`;
}

export function buildAddRoleParentQuery(mapping: SchemaMapping): string {
  const rp = mapping.roleParents;
  const q = quoteIdent;
  const qt = (table: string) => quoteQualified(mapping.schema, table);
  return `INSERT INTO ${qt(rp.table)} (${q(rp.childRoleId)}, ${q(rp.parentRoleId)}) VALUES ($1, $2)`;
}

export function buildRemoveRoleParentQuery(mapping: SchemaMapping): string {
  const rp = mapping.roleParents;
  const q = quoteIdent;
  const qt = (table: string) => quoteQualified(mapping.schema, table);
  return `DELETE FROM ${qt(rp.table)} WHERE ${q(rp.childRoleId)} = $1 AND ${q(rp.parentRoleId)} = $2`;
}

export async function fetchRoleAncestors(
  db: PgQueryable,
  mapping: SchemaMapping,
  roleId: string
): Promise<AdminRole[]> {
  const visited = new Set<string>([roleId]);
  const ancestors: AdminRole[] = [];
  let frontier = [roleId];
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const id of frontier) {
      const result = await db.query(buildListRoleParentsQuery(mapping), [id]);
      for (const r of result.rows as { id: string; name: string; is_admin: boolean }[]) {
        if (visited.has(r.id)) continue;
        visited.add(r.id);
        ancestors.push({ id: r.id, name: r.name, isAdmin: r.is_admin });
        next.push(r.id);
      }
    }
    frontier = next;
  }
  return ancestors;
}

/**
 * Runs `fn` inside a transaction, serialized against every other concurrent
 * `addRoleParent` call via a transaction-scoped advisory lock keyed on the
 * role-parents table name — not row locks, since the thing being protected
 * (acyclicity of the whole graph) isn't expressible as a lock on any fixed
 * set of rows. Without this, two concurrent `addRoleParent` calls could
 * each read the graph before the other's edge exists, each pass their own
 * cycle check, and then both insert — closing a cycle despite each call
 * individually rejecting it (a TOCTOU race between the ancestor walk and
 * the `INSERT`). Serializing writers is cheap here: this is an
 * admin-operation-rate path, not the hot `check`/`explain` read path.
 *
 * A `Pool` gets a dedicated client and a `READ COMMITTED` transaction of its
 * own, so that the check reads what the writer before it committed. On a single
 * connection (a `Client` or `PoolClient`) the work joins the transaction the
 * caller has open, under a savepoint, so that their commit or rollback still
 * decides it; that transaction must be `READ COMMITTED`. With none open, one is
 * started here. Calls made through this function on one connection take turns;
 * other queries must not run on that connection at the same time, as a failure
 * here rolls them back too.
 */
export async function withRoleParentsWriteLock<T>(
  pool: PgQueryable,
  mapping: SchemaMapping,
  fn: (db: PgQueryable) => Promise<T>
): Promise<T> {
  const work = async (db: PgQueryable): Promise<T> => {
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [mapping.roleParents.table]);
    return fn(db);
  };

  if (isPool(pool)) {
    const client = await pool.connect();
    try {
      return await inTransaction(client, work);
    } finally {
      client.release();
    }
  }

  return inTurn(pool, async () => {
    if (isSingleConnection(pool) && (await openSavepoint(pool))) return inSavepoint(pool, work);
    return inTransaction(pool, work);
  });
}

/** A `PoolClient` has `release`; a `Client` has `connectionParameters`. A `Pool`, or a wrapper of one, has neither. */
function isSingleConnection(db: PgQueryable): boolean {
  const candidate = db as unknown as { release?: unknown; connectionParameters?: unknown };
  return typeof candidate.release === 'function' || candidate.connectionParameters !== undefined;
}

/** Whether `db` hands out dedicated connections. */
export function isPool(db: PgQueryable): db is Pool {
  return typeof (db as Partial<Pool>).connect === 'function' && !isSingleConnection(db);
}

const turns = new WeakMap<PgQueryable, Promise<unknown>>();

/** Runs `fn` after every earlier one for the same connection has finished, whether or not it succeeded. */
function inTurn<T>(db: PgQueryable, fn: () => Promise<T>): Promise<T> {
  const result = (turns.get(db) ?? Promise.resolve()).then(fn, fn);
  turns.set(
    db,
    result.catch(() => undefined)
  );
  return result;
}

const SAVEPOINT = 'zg_role_parents';

/** False when no transaction is open (SQLSTATE 25P01). */
async function openSavepoint(db: PgQueryable): Promise<boolean> {
  try {
    await db.query(`SAVEPOINT ${SAVEPOINT}`);
    return true;
  } catch (err) {
    if ((err as { code?: unknown }).code === '25P01') return false;
    throw err;
  }
}

async function inSavepoint<T>(db: PgQueryable, work: (db: PgQueryable) => Promise<T>): Promise<T> {
  try {
    const { rows } = await db.query<{ transaction_isolation: string }>('SHOW transaction_isolation');
    const level = rows[0]?.transaction_isolation;
    if (level !== 'read committed' && level !== 'read uncommitted') {
      throw createConfigError('roleParents (needs a read committed transaction)');
    }
    const result = await work(db);
    await db.query(`RELEASE SAVEPOINT ${SAVEPOINT}`);
    return result;
  } catch (err) {
    await db.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`).catch(() => undefined);
    await db.query(`RELEASE SAVEPOINT ${SAVEPOINT}`).catch(() => undefined);
    throw err;
  }
}

async function inTransaction<T>(db: PgQueryable, work: (db: PgQueryable) => Promise<T>): Promise<T> {
  await db.query('BEGIN ISOLATION LEVEL READ COMMITTED');
  try {
    const result = await work(db);
    await db.query('COMMIT');
    return result;
  } catch (err) {
    await db.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
}
