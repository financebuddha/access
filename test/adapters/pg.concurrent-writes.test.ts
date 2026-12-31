import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { createPgAdapter, createPgAdminRepository } from '@/adapters/backends/pg.js';
import { createPgColumnPolicyRepository } from '@/adapters/backends/pg-column-policies.js';
import { createPgRowPolicyRepository } from '@/adapters/backends/pg-row-policies.js';
import { generateColumnPolicyBaseSql } from '@/engine/column-policies/sql.js';
import { generateRowPolicyBaseSql } from '@/engine/row-policies/sql.js';
import { freshTestPool, testPolicyCore, testSchemaMapping } from '../helpers/test-db.js';

const ROUNDS = 20;
let pool: pg.Pool;

beforeAll(async () => {
  pool = await freshTestPool();
  await pool.query(generateColumnPolicyBaseSql({ core: testPolicyCore() }).sql);
  await pool.query(generateRowPolicyBaseSql({ core: testPolicyCore() }).sql);
});

afterAll(async () => {
  await pool.end();
});

describe('concurrent writes do not undo one another', () => {
  it('keeps both revocations on a column policy', async () => {
    const repo = createPgColumnPolicyRepository(pool);
    for (let i = 0; i < ROUNDS; i++) {
      const { id } = await repo.createPolicy({
        tableName: 'accounts',
        columnName: `c${String(i)}`,
        roleId: randomUUID(),
        canRead: true,
        canWrite: true,
      });
      await Promise.all([
        repo.updatePolicy({ id, canRead: false }),
        repo.updatePolicy({ id, canWrite: false }),
      ]);
      expect(await repo.getPolicy(id)).toMatchObject({ canRead: false, canWrite: false });
    }
  });

  it('keeps both changes on a row policy', async () => {
    const repo = createPgRowPolicyRepository(pool);
    for (let i = 0; i < ROUNDS; i++) {
      const { id } = await repo.createPolicy({
        tableName: 'accounts',
        roleId: randomUUID(),
        constraints: { region: ['north', 'south'] },
      });
      const roleId = randomUUID();
      await Promise.all([
        repo.updatePolicy({ id, constraints: { region: ['north'] } }),
        repo.updatePolicy({ id, roleId }),
      ]);
      expect(await repo.getPolicy(id)).toMatchObject({ roleId, constraints: { region: ['north'] } });
    }
  });

  it('returns the policy unchanged for an empty update, and null for an unknown id', async () => {
    const repo = createPgColumnPolicyRepository(pool);
    const created = await repo.createPolicy({ tableName: 't', columnName: 'c', roleId: randomUUID() });
    expect(await repo.updatePolicy({ id: created.id })).toEqual(created);
    expect(await repo.updatePolicy({ id: randomUUID(), canRead: false })).toBeNull();
    const rows = createPgRowPolicyRepository(pool);
    const row = await rows.createPolicy({ tableName: 't', roleId: randomUUID(), constraints: {} });
    expect(await rows.updatePolicy({ id: row.id })).toEqual(row);
    expect(await rows.updatePolicy({ id: randomUUID(), orgId: null })).toBeNull();
  });

  it('applies the later setGrants when two callers create the same grant at once', async () => {
    const mapping = testSchemaMapping();
    const admin = createPgAdminRepository(pool, mapping);
    const role = await admin.createRole('writer', false);
    const department = await admin.createDepartment('ops');
    const module = await admin.createModule('invoices');
    const key = { roleId: role.id, departmentId: department.id, moduleId: module.id };
    const first = await pool.connect();
    const second = await pool.connect();
    try {
      await first.query('BEGIN');
      await createPgAdapter(first, mapping).setGrants({ ...key, actions: ['read', 'delete'] });
      const later = createPgAdapter(second, mapping).setGrants({ ...key, actions: [] });
      await new Promise((resolve) => setTimeout(resolve, 100));
      await first.query('COMMIT');
      await later;
      const { rows } = await pool.query<{ actions: string[] }>(
        'SELECT actions FROM grants WHERE module_id = $1',
        [module.id]
      );
      expect(rows).toEqual([{ actions: [] }]);
    } finally {
      first.release();
      second.release();
    }
  });
});

describe('policy updates keep their earlier behaviour', () => {
  it('returns null for an unknown id even when the input is invalid', async () => {
    const repo = createPgRowPolicyRepository(pool);
    await expect(repo.updatePolicy({ id: randomUUID(), roleId: 'not-a-uuid' })).resolves.toBeNull();
    const columns = createPgColumnPolicyRepository(pool);
    await expect(columns.updatePolicy({ id: randomUUID(), roleId: 'not-a-uuid' })).resolves.toBeNull();
  });

  it('still writes the row for an update with no fields', async () => {
    const repo = createPgRowPolicyRepository(pool);
    const { id } = await repo.createPolicy({ tableName: 't', roleId: randomUUID(), constraints: {} });
    const version = async () =>
      (await pool.query<{ v: string }>('SELECT xmin::text AS v FROM row_policies WHERE id = $1', [id]))
        .rows[0]?.v;
    const before = await version();
    await repo.updatePolicy({ id });
    expect(await version()).not.toBe(before);
  });
});

describe('setGrants where a trigger suppresses an unchanged row', () => {
  it('still succeeds when repeated', async () => {
    const mapping = testSchemaMapping();
    if (mapping) return; // only the unmapped statement reports whether it wrote
    const admin = createPgAdminRepository(pool);
    const role = await admin.createRole('suppressed', false);
    const department = await admin.createDepartment('suppressed');
    const module = await admin.createModule('suppressed');
    const key = { roleId: role.id, departmentId: department.id, moduleId: module.id };
    await pool.query(
      `CREATE FUNCTION zg_test_skip() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END'`
    );
    await pool.query(
      'CREATE TRIGGER aaa_skip BEFORE UPDATE ON grants FOR EACH ROW EXECUTE FUNCTION zg_test_skip()'
    );
    try {
      const repo = createPgAdapter(pool);
      await repo.setGrants({ ...key, actions: ['read'] });
      await expect(repo.setGrants({ ...key, actions: ['read'] })).resolves.toBeUndefined();
    } finally {
      await pool.query('DROP TRIGGER aaa_skip ON grants; DROP FUNCTION zg_test_skip()');
    }
  });
});
