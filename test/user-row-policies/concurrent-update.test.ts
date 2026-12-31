import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { createPgUserRowPolicyRepository } from '@/adapters/backends/pg-user-row-policies.js';
import { URP_SCHEMA, clearPolicies, setupUserRowFixtures } from './fixtures.js';

let pool: pg.Pool;

beforeAll(async () => {
  pool = await setupUserRowFixtures({ protectReports: false });
});

afterAll(async () => {
  await pool.end();
});

describe('user row policy repository: concurrent updates', () => {
  it('keeps both changes', async () => {
    const repo = createPgUserRowPolicyRepository(pool, { schema: URP_SCHEMA });
    for (let i = 0; i < 20; i++) {
      await clearPolicies(pool);
      const { id } = await repo.createPolicy({
        table: { schema: URP_SCHEMA, name: 'reports' },
        targetColumn: 'region_code',
        support: {
          schema: URP_SCHEMA,
          table: 'user_regions',
          userColumn: 'user_id',
          valueColumn: 'region_code',
        },
        bypassRoleIds: [randomUUID()],
      });
      await Promise.all([
        repo.updatePolicy({ id, bypassRoleIds: [] }),
        repo.updatePolicy({ id, active: false }),
      ]);
      expect(await repo.getPolicy(id)).toMatchObject({ bypassRoleIds: [], active: false });
    }
  });
});
