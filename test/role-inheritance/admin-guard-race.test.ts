import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { createPgAdminRepository } from '@/adapters/backends/pg.js';
import { freshTestPool } from '../helpers/test-db.js';

/** createRole on a single connection takes no library lock, so the database has to hold the rule. */
describe('an admin role never gets a parent, even with two connections writing at once', () => {
  let pool: pg.Pool;
  beforeAll(async () => {
    pool = await freshTestPool();
  });
  afterAll(async () => {
    await pool.end();
  });

  async function twoRoles(): Promise<{ child: string; parent: string; name: string }> {
    const [child, parent, name] = [randomUUID(), randomUUID(), `r-${randomUUID()}`];
    await pool.query('INSERT INTO roles (id, name, is_admin) VALUES ($1, $2, false), ($3, $4, false)', [
      child,
      name,
      parent,
      `p-${parent}`,
    ]);
    return { child, parent, name };
  }

  /** Runs `second` while `first` is written but not committed, then commits `first`. */
  async function race(
    first: (db: pg.PoolClient) => Promise<unknown>,
    second: (db: pg.PoolClient) => Promise<unknown>
  ): Promise<PromiseSettledResult<unknown>> {
    const [a, b] = [await pool.connect(), await pool.connect()];
    try {
      await a.query('BEGIN');
      await first(a);
      const pending = Promise.allSettled([second(b)]);
      await new Promise((resolve) => setTimeout(resolve, 200));
      await a.query('COMMIT');
      const [result] = await pending;
      return result;
    } finally {
      a.release();
      b.release();
    }
  }

  const addParent = (child: string, parent: string) => (db: pg.PoolClient) =>
    db.query('INSERT INTO role_parents (child_role_id, parent_role_id) VALUES ($1, $2)', [child, parent]);
  const promote = (name: string) => (db: pg.PoolClient) => createPgAdminRepository(db).createRole(name, true);

  it('refuses the promotion that loses to a new parent', async () => {
    const { child, parent, name } = await twoRoles();
    const result = await race(addParent(child, parent), promote(name));
    expect(result).toMatchObject({
      status: 'rejected',
      reason: { name: 'ConfigError', message: expect.stringContaining('createRole.isAdmin') as string },
    });
  });

  it('refuses the parent that loses to a promotion', async () => {
    const { child, parent, name } = await twoRoles();
    const add = (db: pg.PoolClient) =>
      createPgAdminRepository(db).addRoleParent({ childRoleId: child, parentRoleId: parent });
    const result = await race(promote(name), add);
    expect(result).toMatchObject({ status: 'rejected', reason: { name: 'ConfigError' } });
  });
});
