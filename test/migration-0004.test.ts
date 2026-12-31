import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { createPgAdapter, createPgAdminRepository } from '@/adapters/backends/pg.js';
import { freshTestPool, testSchemaMapping } from './helpers/test-db.js';

let pool: pg.Pool;

beforeAll(async () => {
  pool = await freshTestPool();
});

afterAll(async () => {
  await pool.query('DROP PUBLICATION IF EXISTS zg_test_pub');
  await pool.end();
});

describe('migration 0004: grants in a publication', () => {
  it('still lets grants be updated and removed', async () => {
    await pool.query('DROP PUBLICATION IF EXISTS zg_test_pub');
    await pool.query('CREATE PUBLICATION zg_test_pub FOR TABLE grants');
    const mapping = testSchemaMapping();
    const admin = createPgAdminRepository(pool, mapping);
    const role = await admin.createRole('r', false);
    const department = await admin.createDepartment('d');
    const module = await admin.createModule('m');
    const key = { roleId: role.id, departmentId: department.id, moduleId: module.id };
    const repo = createPgAdapter(pool, mapping);
    await repo.setGrants({ ...key, actions: ['read'] });
    await repo.setGrants({ ...key, actions: [] });
    await expect(repo.removeGrant(key)).resolves.toBe(true);
  });
});
