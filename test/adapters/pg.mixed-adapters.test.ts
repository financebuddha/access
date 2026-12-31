import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { check } from '@/engine/check.js';
import { explain } from '@/engine/explain.js';
import { createPgAdapter, createPgAdminRepository } from '@/adapters/backends/pg.js';
import { ADMIN_UI_SCHEMA_MAPPING } from '@/engine/schema-mapping.js';
import { freshTestPool } from '../helpers/test-db.js';

/** A service that has not mapped `grants.orgId` yet shares a database with one that has. */
describe('an adapter without grants.orgId beside one with it', () => {
  let pool: pg.Pool;
  const [org, other, role, dept, mod, user] = [1, 2, 3, 4, 5, 6].map(() => randomUUID()) as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];

  beforeAll(async () => {
    pool = await freshTestPool();
    await pool.query('INSERT INTO orgs (id, name) VALUES ($1, $2), ($3, $4)', [org, 'a', other, 'b']);
    await pool.query('INSERT INTO roles (id, name, is_admin) VALUES ($1, $2, false)', [role, 'r']);
    await pool.query('INSERT INTO departments (id, name) VALUES ($1, $2)', [dept, 'd']);
    await pool.query('INSERT INTO modules (id, key) VALUES ($1, $2)', [mod, 'm']);
    await pool.query('INSERT INTO users (id, email) VALUES ($1, $2)', [user, 'u@example.com']);
    await pool.query(
      'INSERT INTO assignments (user_id, role_id, org_id, department_id) VALUES ($1, $2, $3, $4)',
      [user, role, other, dept]
    );
  });
  afterAll(async () => {
    await pool.end();
  });

  const grant = { roleId: role, departmentId: dept, moduleId: mod };
  const mapped = () => createPgAdapter(pool, ADMIN_UI_SCHEMA_MAPPING);
  const orgRow = async () =>
    (await pool.query('SELECT actions FROM grants WHERE org_id = $1', [org])).rows as { actions: string[] }[];

  it('neither applies, lists, changes nor removes the grant of one organization', async () => {
    await mapped().setGrants({ ...grant, orgId: org, actions: ['read'] });
    const unmapped = createPgAdapter(pool);
    const query = { userId: user, orgId: other, module: 'm', action: 'read' };

    expect((await check(unmapped, query)).allowed).toBe(false);
    expect((await explain(unmapped, query)).allowed).toBe(false);
    expect(await createPgAdminRepository(pool).listGrants()).toEqual([]);

    await unmapped.setGrants({ ...grant, actions: ['write'] });
    expect(await orgRow()).toEqual([{ actions: ['read'] }]);
    expect((await check(unmapped, { ...query, action: 'write' })).allowed).toBe(true);

    await unmapped.removeGrant(grant);
    expect(await orgRow()).toEqual([{ actions: ['read'] }]);
    expect((await check(unmapped, { ...query, action: 'write' })).allowed).toBe(false);
  });
});
