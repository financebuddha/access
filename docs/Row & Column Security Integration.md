# Row & Column Security — Integration Guide

> **Not part of 0.1.0.** The features in this guide are not exported by the released package. They are planned for
> 0.2.0, after their isolation fixes.

**This is the main entry point.** It's a single, worked-example-driven
overview of `@zap-in/access`'s three composable Postgres security features,
built on top of (not replacing) the core `check`/`enforce`/`scopeWhere`
access-control model.

| Feature | Governs |
|---|---|
| **Base access control** (`check`/`enforce`/`assignments`) | *which endpoints/actions* a role may use (the foundation the other three sit on top of) |
| **Row-level policies** | *which rows* a role sees |
| **Column-level masking** | *which columns* a role sees (`NULL` if not) |
| **Column write-permission check** | *which columns* a role may write |

All three share one mental model: **a developer runs a one-time, reviewed
migration per table; after that, every admin-made rule change is a plain
data write — no DDL, no deploy, ever again** for that table. All three
reuse the *same* caller-identity mechanism — there is only one way to tell
the database who's asking, used by every feature.

## 1. One-time setup (developer, reviewed migration)

Run once per database, then once more per table you want to protect.

```ts
import {
  generateRowPolicyBaseSql, generateRowPolicyTableSql,
  generateColumnPolicyBaseSql, generateColumnMaskViewSql,
} from '@zap-in/access';

// Shared objects — once per database, per feature you use:
await pool.query(generateRowPolicyBaseSql().sql);     // zg_row_policies, zg_row_visible(...)
await pool.query(generateColumnPolicyBaseSql().sql);  // zg_column_policies, zg_column_visible(...), zg_column_writable(...)

// Per protected table:
await pool.query(generateRowPolicyTableSql({ table: 'accounts' }).sql);
await pool.query(generateColumnMaskViewSql({
  table: 'accounts',
  columns: ['id', 'org_id', 'region_code', 'ssn'],
  exemptColumns: ['id', 'org_id'], // never masked — primary/foreign keys, join targets
}).sql);
```

None of this SQL is ever executed by the library — every generator returns
`{ sql }` for you to review and paste into your own migration. After this
runs, `accounts` is row-filtered by Postgres itself, and
`accounts_secured` is a column-masked view over it. **Nothing
below this point is ever DDL again.**

**Using a custom `schemaMapping`?** (your `assignments`/`roles` tables have
different names/columns than the defaults) — derive the generators' `core`
option from it instead of configuring the mapping twice:
```ts
import { toRowPolicyCoreMapping } from '@zap-in/access';
const core = toRowPolicyCoreMapping(schemaMapping); // same mapping already passed to createPgAdapter
await pool.query(generateRowPolicyBaseSql({ core }).sql);
await pool.query(generateColumnPolicyBaseSql({ core }).sql);
```
## 2. Bind caller identity once per request

Every feature reads the same two session values (`userId`/`orgId`); role
and department are resolved *live*, by joining your real `assignments`
table — never trusted as something the client asserts.

```ts
import { createIdentityAwarePool, withCallerIdentity } from '@zap-in/access';

const pool = createIdentityAwarePool(rawPgPool); // once, at startup

app.use((req, res, next) => {
  withCallerIdentity({ userId: req.user.id, orgId: req.user.orgId }, () => next()).catch(next);
});

// every existing pool.query(...) call anywhere else in the app — unchanged.
```

A query run with no enclosing `withCallerIdentity` passes straight through
unchanged to whatever default-deny behavior the protected table/view
already has — nothing extra to configure for background jobs or migrations
that never touch this feature.

## 3. Manage rules as data (admin, no developer involvement)

```ts
import { createPgRowPolicyRepository, createPgColumnPolicyRepository } from '@zap-in/access/adapters/backends/pg';
import { createRowPolicy, createColumnPolicy } from '@zap-in/access';

const rowRepo = createPgRowPolicyRepository(pool);
const colRepo = createPgColumnPolicyRepository(pool);

await createRowPolicy(rowRepo, {
  tableName: 'accounts', roleId: agentRoleId, orgId: orgAId,
  constraints: { region_code: ['EMEA'] },
});
await createColumnPolicy(colRepo, {
  tableName: 'accounts', columnName: 'ssn', roleId: complianceRoleId,
});
```

Every one of these is a plain `INSERT`/`UPDATE`/`DELETE` — takes effect on
the very next query, no cache, no restart.

## 4. Use cases

### UC1 — Dept-scoped row visibility within a shared table
A table has rows for multiple departments. One policy per department grants
visibility; a user querying the table sees only their department's rows,
even if the app forgets an explicit filter.
```ts
await createRowPolicy(rowRepo, {
  tableName: 'sales_reports', roleId: marketingRoleId, departmentId: marketingDeptId,
  constraints: { department_id: [marketingDeptId] },
});
```

### UC2 — Same role, different orgs, different allowed values
Org A's agents and Org B's agents hold the *same* role (`agent`) and the
*same* department (`Marketing`), but must see disjoint `region_code`
slices of the same table. This is two policy rows differentiated by
`org_id`, each with its own constraint — no special-casing needed:
```ts
await createRowPolicy(rowRepo, {
  tableName: 'accounts', roleId: agentRoleId, orgId: orgAId, departmentId: marketingDeptId,
  constraints: { region_code: ['EMEA'] },
});
await createRowPolicy(rowRepo, {
  tableName: 'accounts', roleId: agentRoleId, orgId: orgBId, departmentId: marketingDeptId,
  constraints: { region_code: ['APAC'] },
});
```
An Org A agent's query against `accounts` matches only the first
policy (its `org_id` doesn't match the second); an Org B agent's query
matches only the second. Neither can ever see the other's rows, and the
pattern is identical for any other table/column — nothing here is specific
to `accounts` or `region_code`.

### UC3 — Admin-defined arbitrary column constraint, no deploy
Need to restrict a role to rows where `region_code IN (...)`, and that list
changes over time. Admin edits the policy's constraint directly:
```ts
await updateRowPolicy(rowRepo, { id: policyId, constraints: { region_code: ['X', 'Y'] } });
```
Takes effect on the next query. No migration, no redeploy, no developer.

### UC4 — AND within a policy, OR across policies
- **AND:** "Org A's agents see rows where `region_code` is X **and**
  `segment` is SMB" → one policy, two constraint columns:
  `constraints: { region_code: ['X'], segment: ['SMB'] }`.
- **OR:** "visible if `region_code` is X, *or separately* if `segment` is
  SMB regardless of `region_code`" → **two** policy rows, same
  role/org/department, each with one constraint. `createRowPolicy`
  deliberately allows duplicate `(table, role, org, department)` tuples for
  exactly this reason.

### UC5 — PII masking: hide a column from everyone except a specific role
`ssn` should be invisible to every role except `compliance`. Query the
masked view instead of the base table; nothing else changes:
```ts
await createColumnPolicy(colRepo, { tableName: 'accounts', columnName: 'ssn', roleId: complianceRoleId });

await withCallerIdentity({ userId, orgId }, async () => {
  const { rows } = await pool.query('SELECT * FROM accounts_secured');
  // ssn is NULL for every role except compliance; id/org_id (exempt) always real.
});
```

### UC6 — Row filtering and column masking composed on one query
Both features apply together automatically when a protected table also has
a masked view (`security_invoker = true` carries the base table's RLS
policy through the view):
```ts
// agent role: row-level policy restricts to region_code = 'X'; column policy reveals region_code, masks ssn
const { rows } = await pool.query('SELECT * FROM accounts_secured');
// rows: only region_code='X' rows, each with region_code visible and ssn NULL
```

### UC7 — Check-then-write for a governed column
`region_code` should only be editable by `compliance`. Check before
writing — the write itself is completely ordinary:
```ts
import { assertColumnsWritable } from '@zap-in/access';

await withCallerIdentity({ userId, orgId }, async () => {
  await assertColumnsWritable(pool, { tableName: 'accounts', columns: ['region_code'] });
  // throws ForbiddenError if not writable; otherwise:
  await pool.query('UPDATE accounts SET region_code = $1 WHERE id = $2', [value, id]);
  // masked re-read, if wanted:
  const { rows } = await pool.query('SELECT * FROM accounts_secured WHERE id = $1', [id]);
});
```
Only the column(s) actually supplied are ever checked — an update that
never touches `ssn` never asks about `ssn`'s write permission, so database
defaults, generated columns, and `ON CONFLICT` are simply never in scope
for this check.

### UC8 — Default deny: missing identity or missing rule
A background job or misconfigured path runs a query with no identity
bound, or a role genuinely has no matching policy for a table: row-level
queries return zero rows, column-masked queries return `NULL` for every
governed column, and `assertColumnsWritable` throws. Nothing needs
configuring to get this — it falls out of `NULL`-equality semantics on the
session GUCs.

### UC9 — Defense in depth with `enforce`/`scopeWhere`
These features are additive, not a replacement. `enforce()` still denies an
unauthorized endpoint/action before the database is touched at all; row
and column policies are a database-level backstop for *within* an
already-permitted table, so a forgotten `scopeWhere()` call can't expose
unfiltered data the way it could before.

### UC10 — Per-user visibility from your own mapping table (user row policies)

Role policies cannot say "Alex sees only EMEA accounts" without a role per person. User row policies read the mapping you
already keep (`account_assignments(user_id, region_code)`, arrays, or a user → team → region junction) and filter the
protected table by the bound user id; `whenNoRecord` decides whether a user with no mapping sees nothing or everything.
They are `RESTRICTIVE`, so adding one to a table with role policies only narrows access. See the README, section 13.

## 5. Rollout safety — read this before enabling on a live table

Enabling `FORCE ROW LEVEL SECURITY` (or switching app code to query a new
masked view) on a table with **zero** existing policy rows makes it
instantly invisible/fully-masked to everyone, because this is a default-deny
system. Seed policies that match your current intended access **before**
applying the generated table/view SQL in production — this is a documented
ordering requirement, not something the library enforces structurally
(table enablement is the
developer's own explicit, reviewed responsibility).

## 6. Privileges & threat model

- `zg_row_visible`/`zg_column_visible`/`zg_column_writable` run as
  `INVOKER` by default — the querying DB role needs read access to the
  policy tables and core `assignments`/`roles` data; grant the minimum
  required.
- The app's DB role must be `NOBYPASSRLS` and should not otherwise be able
  to bypass the generated protections (direct unrestricted access, a
  superuser/owner connection, etc.) — superusers and table owners bypass
  RLS by Postgres's own rules, outside this library's threat model.
- `assertColumnsWritable` adds no new privilege surface — it's a read-only
  check in front of whatever write privilege the app's role already has.

## 7. Where to go for more detail

See `README.md` sections 8–9 for copy-pasteable snippets.
