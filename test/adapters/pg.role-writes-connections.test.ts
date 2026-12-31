import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { createPgAdminRepository } from '@/adapters/backends/pg.js';
import { freshTestPool, testDatabaseUrl, testSchemaMapping } from '../helpers/test-db.js';

let pool: pg.Pool;
let seq = 0;

beforeAll(async () => {
  pool = await freshTestPool();
});

afterAll(async () => {
  await pool.end();
});

const mapping = testSchemaMapping();
const admin = () => createPgAdminRepository(pool, mapping);
const newRole = () => admin().createRole(`r${String(seq++)}`, false);

async function parentsOf(id: string): Promise<string[]> {
  return (await admin().listRoleParents(id)).map((r) => r.id);
}

async function withPoolClient<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

describe('role writes on a single connection', () => {
  it('works on a PoolClient with no open transaction', async () => {
    const [child, parent] = [await newRole(), await newRole()];
    await withPoolClient((client) =>
      createPgAdminRepository(client, mapping).addRoleParent({
        childRoleId: child.id,
        parentRoleId: parent.id,
      })
    );
    expect(await parentsOf(child.id)).toEqual([parent.id]);
  });

  it('works on a Client', async () => {
    const role = await newRole();
    const client = new pg.Client({ connectionString: testDatabaseUrl() });
    await client.connect();
    try {
      await createPgAdminRepository(client, mapping).updateRole({ id: role.id, isAdmin: true });
    } finally {
      await client.end();
    }
    expect((await admin().listRoles()).find((r) => r.id === role.id)?.isAdmin).toBe(true);
  });

  it("stays inside the caller's transaction, so their rollback undoes it", async () => {
    const [child, parent] = [await newRole(), await newRole()];
    await withPoolClient(async (client) => {
      await client.query('BEGIN');
      await createPgAdminRepository(client, mapping).addRoleParent({
        childRoleId: child.id,
        parentRoleId: parent.id,
      });
      await client.query('ROLLBACK');
    });
    expect(await parentsOf(child.id)).toEqual([]);
  });

  it("leaves the caller's transaction usable after a refusal", async () => {
    const role = await newRole();
    await withPoolClient(async (client) => {
      await client.query('BEGIN');
      await expect(
        createPgAdminRepository(client, mapping).addRoleParent({
          childRoleId: role.id,
          parentRoleId: role.id,
        })
      ).rejects.toThrow();
      expect((await client.query('SELECT 1 AS n')).rows).toEqual([{ n: 1 }]);
      await client.query('COMMIT');
    });
  });

  it('refuses a repeatable read transaction, where the cycle check could read stale data', async () => {
    const [child, parent] = [await newRole(), await newRole()];
    await withPoolClient(async (client) => {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      await expect(
        createPgAdminRepository(client, mapping).addRoleParent({
          childRoleId: child.id,
          parentRoleId: parent.id,
        })
      ).rejects.toThrow(/read committed/i);
      await client.query('ROLLBACK');
    });
  });

  it('never closes a cycle when the connection default is stricter than read committed', async () => {
    const strict = new pg.Pool({
      connectionString: testDatabaseUrl(),
      options: '-c default_transaction_isolation=repeatable\\ read',
    });
    try {
      const repo = createPgAdminRepository(strict, mapping);
      for (let i = 0; i < 10; i++) {
        const [a, b] = [await newRole(), await newRole()];
        const results = await Promise.allSettled([
          repo.addRoleParent({ childRoleId: a.id, parentRoleId: b.id }),
          repo.addRoleParent({ childRoleId: b.id, parentRoleId: a.id }),
        ]);
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      }
    } finally {
      await strict.end();
    }
  });
});

describe('createRole cannot turn a role with parents into an admin', () => {
  it('refuses and leaves the role as it was', async () => {
    const [child, parent] = [await newRole(), await newRole()];
    await admin().addRoleParent({ childRoleId: child.id, parentRoleId: parent.id });
    await expect(admin().createRole(child.name, true)).rejects.toThrow(/cannot have a parent/);
    expect((await admin().listRoles()).find((r) => r.id === child.id)?.isAdmin).toBe(false);
  });

  it('still creates a new admin role and promotes a role without parents', async () => {
    expect((await admin().createRole(`boss${String(seq++)}`, true)).isAdmin).toBe(true);
    const plain = await newRole();
    expect(await admin().createRole(plain.name, true)).toMatchObject({ id: plain.id, isAdmin: true });
  });
});

const isAdminRole = async (id: string) => (await admin().listRoles()).find((r) => r.id === id)?.isAdmin;

/** A role that has a parent, so it must never become an admin. */
async function childRole() {
  const [child, parent] = [await newRole(), await newRole()];
  await admin().addRoleParent({ childRoleId: child.id, parentRoleId: parent.id });
  return child;
}

describe('createRole on connections it cannot open a transaction on', () => {
  const queryOnly = (db: pg.Pool | pg.PoolClient) => ({ query: db.query.bind(db) }) as unknown as pg.Pool;

  it("leaves the caller's transaction alone behind a query-only wrapper", async () => {
    const name = `wrapped${String(seq++)}`;
    await withPoolClient(async (client) => {
      await client.query('BEGIN');
      await createPgAdminRepository(queryOnly(client), mapping).createRole(name, true);
      await client.query('ROLLBACK');
    });
    expect((await admin().listRoles()).some((r) => r.name === name)).toBe(false);
  });

  it('keeps the admin rule behind a query-only wrapper of a pool', async () => {
    const child = await childRole();
    const repo = createPgAdminRepository(queryOnly(pool), mapping);
    await expect(repo.createRole(child.name, true)).rejects.toThrow(/cannot have a parent/);
    expect(await isAdminRole(child.id)).toBe(false);
  });

  it.each([true, false])(
    'keeps both calls apart on one client (refused call first: %s)',
    async (refusedFirst) => {
      const child = await childRole();
      const name = `both${String(seq++)}`;
      await withPoolClient(async (client) => {
        const repo = createPgAdminRepository(client, mapping);
        const refused = () => repo.createRole(child.name, true);
        const valid = () => repo.createRole(name, true);
        const calls = refusedFirst ? [refused(), valid()] : [valid(), refused()];
        const results = await Promise.allSettled(calls);
        expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
      });
      expect(await isAdminRole(child.id)).toBe(false);
      expect((await admin().listRoles()).some((r) => r.name === name)).toBe(true);
    }
  );

  it('works in a repeatable read transaction, as before', async () => {
    const name = `rr${String(seq++)}`;
    await withPoolClient(async (client) => {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      await createPgAdminRepository(client, mapping).createRole(name, true);
      await client.query('COMMIT');
    });
    expect((await admin().listRoles()).some((r) => r.name === name)).toBe(true);
  });

  it('accepts a role that is already an admin, whatever its parents', async () => {
    const child = await childRole();
    // Data written before migration 0005, which now refuses this state.
    await pool.query('ALTER TABLE roles DISABLE TRIGGER zg_parented_admin');
    await pool.query('UPDATE roles SET is_admin = true WHERE id = $1', [child.id]);
    await pool.query('ALTER TABLE roles ENABLE TRIGGER zg_parented_admin');
    await expect(admin().createRole(child.name, true)).resolves.toMatchObject({ isAdmin: true });
  });
});

describe('two role writes at once on one client', () => {
  it.each([false, true])('never closes a cycle (caller transaction open: %s)', async (inTransaction) => {
    const [a, b] = [await newRole(), await newRole()];
    await withPoolClient(async (client) => {
      if (inTransaction) await client.query('BEGIN');
      const repo = createPgAdminRepository(client, mapping);
      const results = await Promise.allSettled([
        repo.addRoleParent({ childRoleId: a.id, parentRoleId: b.id }),
        repo.addRoleParent({ childRoleId: b.id, parentRoleId: a.id }),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      if (inTransaction) await client.query('COMMIT');
    });
    expect([...(await parentsOf(a.id)), ...(await parentsOf(b.id))]).toHaveLength(1);
  });

  it('refuses a serializable transaction too', async () => {
    const [child, parent] = [await newRole(), await newRole()];
    await withPoolClient(async (client) => {
      await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      await expect(
        createPgAdminRepository(client, mapping).addRoleParent({
          childRoleId: child.id,
          parentRoleId: parent.id,
        })
      ).rejects.toThrow(/read committed/i);
      await client.query('ROLLBACK');
    });
  });
});
