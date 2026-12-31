# @zap-in/access

Org/department/role access control for backend apps: a plain data model, one
SQL check you can paste into psql, and a framework-agnostic enforcement
function.

Database row-level policies, per-user row policies, column masking and the
module field catalog are not part of 0.1.0; they are planned for 0.2.0.

- **Plain code, no magic.** No ORM, no decorators, no generated code.
- **Minimal runtime surface.** Core has zero runtime dependencies. `check`/
  `explain`/the admin functions talk to an `AccessRepository` interface, not
  SQL directly — the shipped implementation is `pg`-backed
  (`@zap-in/access/adapters/backends/pg`), but any backend can implement the same
  interface.
- **Default deny.** No matching row, no access.
- **No automatic query filtering.** The library returns a decision and a
  scope; your app writes its own `WHERE` clause with it.
- **Export only functions.** No classes, including errors — `ConfigError`,
  `ForbiddenError`, `DuplicateAssignmentError`, `InvalidReferenceError` are
  TypeScript types for real `Error` instances built by a `createXError(...)`
  factory and identified with a matching `isXError(err)` type guard, never a
  class to `new` or `instanceof`-check.

## Install

`@zap-in/access` is not on the npm registry yet; publication is pending. Until it
is, clone this repository, pack it and install the tarball into your project
(`npm ci` builds `dist/` through the package's `prepare` script):

```sh
# in your clone of this repository
npm ci && npm pack

# in your project
npm install /path/to/access/zap-in-access-*.tgz pg
```

Requirements: Node.js 20 or later, and PostgreSQL 15 or later (the schema uses
`UNIQUE NULLS NOT DISTINCT`). `pg` 8 or later is an optional peer dependency,
needed only for the Postgres adapter (`@zap-in/access/adapters/backends/pg`).

The package has three entry points: `@zap-in/access` (the functions and types),
`@zap-in/access/adapters/backends/pg` (the Postgres adapter and SQL generators) and
`@zap-in/access/testing` (coverage assertions for your own test suite). Each ships
as ESM and CommonJS with type declarations.

## Branches

Code flows `dev` → `staging` → `main`, always by pull request:

- **`dev`** receives work. Clone this branch to build, test or contribute, and open pull requests against it.
- **`staging`** receives pull requests only from `dev`. It is where changes are reviewed and approved before a
  release; nothing is published from it.
- **`main`** (the default branch) receives pull requests only from `staging`. A merge into `main` starts a release
  (see "Releasing").

Promotions (`dev` → `staging`, `staging` → `main`) are fast-forward only, with no merge commits.

## Wiring up a new project

Six steps end-to-end — this is the whole integration surface, there's
nothing else to configure:

1. **Install** (above).
2. **Apply the schema** — run every `.sql` file under `migrations/` against
   your database once, in filename order. If you already have tables under different names, don't
   rename anything — pass a `schemaMapping` instead (see "Pre-existing
   tables?" below).
3. **Construct one adapter at startup** — `createPgAdapter(pool)`. Do this
   once and inject the result everywhere; it's not meant to be constructed
   per request. Already have a `pg.Pool` elsewhere in your app? Reuse it —
   the adapter doesn't open its own connection or care what else uses the
   same pool.
4. **Populate your data** — roles, grants, assignments, via direct inserts or
   the admin functions (`assignRole`, `setGrants`, `revokeRole`, `copyAssignments`).
5. **Define once**: an `accessMap` (which endpoint needs which
   `[module, action]`) and `publicFields` (which ones skip the check).
6. **Call `enforce(...)` per request** with your adapter, the map, and the
   caller's `{ userId, orgId }`. Throws `ForbiddenError` on deny; returns a
   `Scope` on allow — feed it to `scopeWhere()` for row-level filtering.

Steps 2 and 4 are deliberately left manual: this library never touches your
database schema or data without you explicitly running something yourself
(see the design principles at the top).

## Quickstart

### 1. Construct the adapter

Create your own `users` table first, then run every `.sql` file under
`migrations/` against your database, in filename order. `0000_init.sql` creates `orgs`, `departments`, `modules`, `roles`,
`grants`, and `assignments` (including the `assignments.user_id` foreign key
to your `users(id)`); the later files are needed too.

TypeScript projects also need `@types/pg` installed, because the type
declarations refer to it.

The SQL in `migrations/` is generated from `src/adapters/backends/pg-schema.ts` via
[Drizzle](https://orm.drizzle.team)'s schema-as-code + `drizzle-kit generate`
— but that's a dev-time-only concern for maintaining this library. Nothing
here runs Drizzle at request time, and `drizzle-orm`/`drizzle-kit` are not
runtime or peer dependencies; the adapter's SQL stays hand-written raw SQL,
per this library's "plain SQL you can paste into psql" principle.

```ts
import { Pool } from 'pg';
import { createPgAdapter } from '@zap-in/access/adapters/backends/pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const repository = createPgAdapter(pool);
```

Any backend works if it implements `AccessRepository` — see
`src/engine/repository.ts`'s JSDoc, or `pg.ts` as a reference implementation.
`pg.ts` is run against a shared behavioral contract test
(`test/adapters/repository.contract.ts`), so a new adapter can be verified
the same way.

### 2. Check access directly

```ts
import { check } from '@zap-in/access';

const result = await check(repository, {
  userId,
  orgId,
  module: 'sales',
  action: 'read',
});

if (result.allowed) {
  // result.scope: { orgId, wholeOrg, departmentIds }
}
```

Use `explain` instead of `check` when you need to know *why* a request was
denied (`no_assignment_in_org`, `unknown_module`, `no_grant_for_role_department`,
or `action_not_granted`).

### 3. Enforce access for every endpoint, from one map

`enforce` is plain and framework-agnostic — call it from any transport's
"before the handler runs" hook (an HTTP middleware, a resolver wrapper, an
RPC interceptor, or directly in a handler).

```ts
import { enforce, type AccessMap } from '@zap-in/access';

const accessMap: AccessMap = {
  'Query.salesReports': ['sales', 'read'],
  'Mutation.updateAccount': ['sales', 'update'],
};
const publicFields = ['Query.health'];

const enforceAccess = enforce(accessMap, publicFields, repository);

// anywhere, for any endpoint key:
const scope = await enforceAccess('Query.salesReports', { userId, orgId });
// throws ForbiddenError on deny; returns a Scope on allow, or null for a publicFields entry
```

### 4. Filter rows with the returned scope

The library never rewrites your queries. Declare how each protected table is
scoped, and build the row filter with `scopeWhere`:

```ts
import { scopeWhere } from '@zap-in/access';

const scopedTables = {
  sales_reports: { org: 'org_id', department: 'department_id' },
  org_settings: { org: 'org_id' },
  country_codes: {}, // shared reference data, no filter
  announcements: { org: 'org_id', department: 'department_id', nullDepartmentIsShared: true },
};

if (scope) {
  const w = scopeWhere(scope, scopedTables.sales_reports, 'r', 1);
  await db.query(`SELECT * FROM sales_reports r WHERE ${w.sql}`, w.params);
}
```

`scopeWhere` fails closed: a table with a department column must also declare
its org column. `{ department: 'department_id' }` on its own throws a
`ConfigError` rather than returning an unfiltered `TRUE`. Only `{}` means
"no filter".

Declarations often come from untyped config, so `scopeWhere` also throws a
`ConfigError` naming the field when the alias or a column name is not a plain
identifier (`/^[a-zA-Z_][a-zA-Z0-9_]*$/`), when `nullDepartmentIsShared` is set
but is not a boolean (a string `"false"` would otherwise read as true), or when
`paramOffset` is not a positive integer.

### 5. Admin operations

```ts
import { assignRole, revokeRole, copyAssignments, setGrants } from '@zap-in/access';

await assignRole(repository, { userId, roleId, orgId, departmentId });
await setGrants(repository, { roleId, departmentId, moduleId, actions: ['read', 'update'] });
```

These are plain functions — the library doesn't expose them as endpoints for
you. Wire one up like any other route, gated by the same `accessMap` as
everything else:

```ts
app.post('/admin/assignments', guard, async (req, res) => {
  await assignRole(repository, req.body);
  res.status(201).json({ assigned: true });
});
```

`'POST /admin/assignments'` just needs an entry in your `accessMap` like any
other endpoint — a whole-org admin role (`isAdmin: true`, `departmentId:
null`) can gate it without a dedicated "admin" module.

`createPgAdminRepository(pool)` covers the admin-backoffice half this
library's own `AccessRepository` doesn't — listing/creating roles,
departments, modules, users, orgs, and joined assignment/grant views for an
admin UI. `syncUsers(admin, externalUsers)` upserts a batch of users from an
external identity provider (your auth or SSO provider) — fetching them is
necessarily provider-specific and stays your own code; this is just the
"loop and upsert" boilerplate that's otherwise identical across apps.

```ts
import { createPgAdminRepository } from '@zap-in/access/adapters/backends/pg';
import { syncUsers } from '@zap-in/access';

const admin = createPgAdminRepository(pool);
const roles = await admin.listRoles();

const providerUsers = await fetchFromYourIdentityProvider(orgId); // your own code
await syncUsers(admin, providerUsers.map((u) => ({ id: u.id, email: u.email, name: u.name })));
```

### 6. Schema-wide coverage checks

Catch an endpoint or table that was never wired up, in your own test suite:

```ts
import { assertAllEndpointsMapped, assertAllTablesScoped } from '@zap-in/access/testing';

assertAllEndpointsMapped(allEndpointKeys, accessMap, publicFields);
assertAllTablesScoped(allProtectedTableNames, scopedTables);
```

### 7. Pre-existing tables? Map them instead of renaming anything

If you already have tables for orgs/departments/modules/roles/grants/assignments/users
under different names, pass a `schemaMapping` when constructing the adapter —
only the tables/columns that actually differ need to be given, the rest fall
back to the defaults. This is set once at construction, not threaded through
every `check`/`explain`/`enforce` call:

```ts
import { createPgAdapter } from '@zap-in/access/adapters/backends/pg';

const schemaMapping = {
  orgs: { table: 'companies', name: 'company_name' },
  assignments: { table: 'role_assignments', userId: 'account_id' },
};

const repository = createPgAdapter(pool, schemaMapping);

// every check()/explain()/enforce() call using this repository now reads/writes the mapped tables
const result = await check(repository, { userId, orgId, module, action });
```

Every mapped table/column name is validated against a strict identifier
allow-list (letters, digits, underscore, not starting with a digit) before
it's ever spliced into SQL — an invalid one throws `ConfigError` naming the
field, rather than silently building bad SQL. This is a runtime, query-time
mapping only; it has no effect on `src/adapters/backends/pg-schema.ts`/
`drizzle-kit`'s migration generation, which always targets the library's own
default-named tables — if you're using `schemaMapping` for pre-existing
tables, you don't need that migration at all.

#### Extra required columns and non-default uniqueness

`upsertOrg`/`createRole`/`createDepartment`/`createModule` only read/write
the minimal columns this library's own concept needs by default (`id`/
`name`/`key`, plus `isAdmin` for roles), with a single-column `ON CONFLICT`
on the name/key column. If your table has its own required business
columns, or role/department names unique *per org* rather than globally,
pass `extraColumns` and (for `createRole`/`createDepartment`) a
`conflictTarget` matching your real unique constraint:

```ts
const admin = createPgAdminRepository(pool, { orgs: { table: 'orgs' } });

await admin.upsertOrg(orgId, 'Acme', { org_code: 'ACME' }); // orgs.org_code is NOT NULL

await admin.createDepartment(
  'Marketing',
  { org_id: orgId, dept_code: 'MKT' },
  { conflictTarget: ['org_id', 'dept_code'] } // composite unique, not a single column on name
);

await admin.createRole(
  'manager',
  false,
  { org_id: orgId },
  { conflictTarget: ['org_id', 'name'] } // role names unique per-org, not globally
);
```

`extraColumns` keys and `conflictTarget` entries are validated against the
same identifier allow-list — an invalid one throws `ConfigError` naming the
field. Omitting both arguments behaves exactly as before.

#### Tables in a non-`public` schema

Pass `schema` on `schemaMapping` to point every generated query at a
non-default Postgres schema — this is the supported way to target a custom
schema; the library does not read or require `search_path` at all:

```ts
const schemaMapping = { schema: 'zg_core' };
const repository = createPgAdapter(pool, schemaMapping);
// every query is schema-qualified: "zg_core"."assignments", "zg_core"."roles", etc.
```

Avoid relying on `search_path` instead: setting it via
`pool.on('connect', client => client.query('SET search_path...'))` races —
the pool can hand the freshly connected client to the next `.query()` call
before that `SET` necessarily finishes, which can surface as a
"client already executing a query" error under load. `schema` has no such
race, since it's spliced directly into each generated statement.

#### Loading `schemaMapping` from a JSON file

`loadSchemaMappingFromFile(path)` reads and validates a `PartialSchemaMapping`
from a JSON file you point it at explicitly — it never scans the filesystem
or looks for a conventional filename:

```ts
import { loadSchemaMappingFromFile } from '@zap-in/access';

const schemaMapping = loadSchemaMappingFromFile('./zapgrant.schema.json');
const repository = createPgAdapter(pool, schemaMapping);
```

```json
// zapgrant.schema.json
{ "schema": "zg_core", "orgs": { "table": "organizations" } }
```

Any table/column omitted from the file falls back to its default
individually, exactly like passing a `PartialSchemaMapping` object inline. A
missing file, malformed JSON, or an invalid identifier anywhere in the file
throws `ConfigError` naming the path.

### 8. Created/updated metadata (`created_at`/`updated_at`/`created_by`/`updated_by`)

Every table this library owns (`orgs`/`departments`/`modules`/`roles`/
`grants`/`assignments`/`role_parents`) carries `created_at`/`updated_at`
timestamps and `created_by`/`updated_by` caller-id columns, populated
entirely by the database — no function signature changes anywhere.
Timestamps are always correct, with zero setup. Caller ids need nothing
beyond wrapping the write in `withCallerIdentity`.

```ts
import { withCallerIdentity } from '@zap-in/access';

await withCallerIdentity({ userId, orgId }, async () => {
  await assignRole(repository, { userId: newUserId, roleId, orgId, departmentId });
  // the new assignments row's created_by/updated_by are now userId — no other code change.
});
```

**No organization? No problem.** Only `userId` is needed for the audit
columns; `orgId` is optional in `withCallerIdentity`, `setCallerIdentity` and
`withCallerTransaction`. For an admin API that has a caller but no
organization, and wants several writes to commit or roll back together:

```ts
import { assignRole, withCallerTransaction } from '@zap-in/access';
import { createPgAdapter, createPgAdminRepository } from '@zap-in/access/adapters/backends/pg';

await withCallerTransaction(pool, { userId }, async (client) => {
  const admin = createPgAdminRepository(client); // both bound to this one transaction
  const access = createPgAdapter(client);
  const role = await admin.createRole('Auditor', false); // created_by/updated_by = userId
  await assignRole(access, { userId: memberId, roleId: role.id, orgId, departmentId }); // all or nothing
});
```

`withCallerTransaction` opens one transaction on one connection, binds the
caller, commits on success and rolls back on error. If the ROLLBACK itself
fails, the connection is destroyed (`release(err)`) instead of being returned
to the pool, so one caller's identity can never reach the next. If you already
manage the transaction yourself, call `setCallerIdentity(client, { userId })`
right after `BEGIN`.

A write made with no identity bound (no enclosing `withCallerIdentity`)
still gets correct `created_at`/`updated_at`; `created_by`/`updated_by`
are simply `NULL` — never an error, never a required refactor.

**Reading the metadata back, and newest-first lists.** Every `list*` method on
the admin repository (`listRoles`, `listDepartments`, `listModules`,
`listUsers`, `listOrgs`, `listAssignments`, `listGrants`) takes
`{ extraColumns?, orderBy? }`. `AUDIT_COLUMNS` names the four metadata columns;
they come back under each row's `extra`, keyed by column name. `orderBy` sorts
by a column of the list's own table; the list's usual order still breaks ties
and rows with a null in that column come last. Without options nothing changes.

```ts
import { AUDIT_COLUMNS } from '@zap-in/access';

const grants = await admin.listGrants({
  extraColumns: [...AUDIT_COLUMNS],
  orderBy: { column: 'created_at', direction: 'desc' }, // newest first
});
grants[0].extra?.created_at; // Date
```

The column must exist on the listed table (an app-owned `users` table without
`created_at` would make `listUsers({ orderBy: { column: 'created_at' } })` fail
with Postgres's own "column does not exist"); names are validated as
identifiers (`ConfigError` otherwise). `created_at`/`created_by` are
immutable even against an `UPDATE` that explicitly tries to change them.

### 9. Remove, rename, deactivate and org-scoped grants (admin UIs)

Five things an admin backoffice needs beyond `assignRole`/`setGrants`. All are
plain functions, and everything that touches a new column is **opt-in**, so
upgrading changes nothing until you use it.

**Change every instance at once.** An adapter without the mapping does not see
`org_id` or `active`: it applies an organization's grant in every organization,
and its `setGrants` and `removeGrant` change every organization's row. Do not
run mapped and unmapped adapters against one database, including during a
rolling deploy.

```ts
import {
  removeGrant,
  setGrants,
  setGrantActive,
  setAssignmentActive,
  setUserAssignmentsActive,
  updateRole,
  updateDepartment,
  ADMIN_UI_SCHEMA_MAPPING,
} from '@zap-in/access';
import { createPgAdapter, createPgAdminRepository } from '@zap-in/access/adapters/backends/pg';

// Opt in once, on both adapters, after applying migrations/0003_admin_ui_gaps.sql
const repository = createPgAdapter(pool, ADMIN_UI_SCHEMA_MAPPING);
const admin = createPgAdminRepository(pool, ADMIN_UI_SCHEMA_MAPPING);

// Delete a grant row (true if it existed). setGrants with [] keeps an empty row instead.
await removeGrant(repository, { roleId, departmentId, moduleId });

// Rename in place: assignments, grants and inheritance keep pointing at the same id.
await updateRole(admin, { id: roleId, name: 'Regional head' });       // AdminRole | null
await updateDepartment(admin, { id: departmentId, name: 'Growth' });  // AdminDepartment | null

// Switch access off and on without deleting it (needs the `active` mapping).
await setAssignmentActive(repository, { userId, roleId, orgId, departmentId, active: false });
await setUserAssignmentsActive(repository, { userId, orgId, active: false }); // "deactivate a user"; returns a count
await setGrantActive(repository, { roleId, departmentId, moduleId, active: false });

// A grant for one org only (needs the `grants.orgId` mapping).
await setGrants(repository, { roleId, departmentId, moduleId, actions: ['read'], orgId });

// Read extra columns back from any list call.
const modules = await admin.listModules({ extraColumns: ['display_name'] });
modules[0]?.extra?.display_name;
```

How the pieces behave:

- **Inactive assignments** are ignored by `check`, `explain`, the generated
  row-policy and column-policy SQL, and `copyAssignments` (it copies only active
  source rows). `assignRole` on an inactive assignment throws
  `DuplicateAssignmentError`: re-activate it instead.
- **Inactive grants** contribute no actions but still count as the role's own
  grant, so they block inheritance from a parent. `explain` reports
  `action_not_granted`. `setGrants` on an existing grant leaves `active` alone.
- **Org-scoped grants:** for a role in org `O`, an org-specific grant for `O`
  *replaces* the org-less grant for the same role, department and module (it is
  not a union). Org-less grants still apply in every other org. Without an
  `orgId`, `removeGrant` and `setGrantActive` target the org-less row.
  A missing org throws `InvalidReferenceError` with field `orgId`.
- **Renames:** a name clash throws `DuplicateNameError` (`entity`, `duplicateName`);
  `updateRole` with `isAdmin: true` on a role that has parents throws `ConfigError`.
- **`extraColumns`** names are checked against the same identifier allow-list as
  every other mapped name (`ConfigError` naming the field). Omit the argument and
  rows have exactly the old shape, with no `extra` key.

If you use a function without its mapping field (`setGrantActive` without
`grants.active`, an `orgId` without `grants.orgId`), it throws `ConfigError`
naming `schemaMapping.<field>`. Without the mapping, no generated SQL mentions
the new columns, so a database that never applied the migration keeps working.
Map only what you need, e.g. `{ assignments: { active: 'is_enabled' } }`, or
spread `ADMIN_UI_SCHEMA_MAPPING` and override.

**Migration `0003_admin_ui_gaps.sql`** (re-runnable) adds `assignments.active`,
`grants.active` (both `boolean NOT NULL DEFAULT true`) and a nullable
`grants.org_id` referencing `orgs`. Existing rows become active and org-less, so
every existing result is unchanged. One step is not purely additive: **`grants`'
primary key `(role_id, department_id, module_id)` is replaced by a unique
constraint over those columns plus `org_id`, `NULLS NOT DISTINCT`** (Postgres
15+, which the `assignments` constraint already needs), because a primary key
cannot contain a nullable column. Your own tables (for example with TEXT ids)
need the equivalent change; use `migrations/0003_admin_ui_gaps.sql` as the reference.

## Config reference

| Concept | Shape |
| --- | --- |
| `AccessRepository` | `{ findCheckRows, findExplainRows, moduleExists, assignRole, revokeRole, copyAssignments, setGrants, removeGrant, setGrantActive, setAssignmentActive, setUserAssignmentsActive }` — the only boundary core logic uses to reach a backend; implement this to add a new adapter |
| `AdminRepository` | `{ listRoles, listDepartments, listModules, listUsers, listOrgs, listAssignments, listGrants, upsertUser, upsertOrg, createRole, createDepartment, createModule, updateRole, updateDepartment, addRoleParent, removeRoleParent, listRoleParents, listRoleAncestors }` — the admin-backoffice reads/writes `AccessRepository` doesn't own; the five `list*` reference-data methods take an optional `{ extraColumns }` |
| `AccessMap` | `Record<endpointKey, [module, action]>` |
| `SchemaMapping` / `PartialSchemaMapping` | `{ schema?, orgs, departments, modules, roles, grants, assignments, users }`, each table `{ table, ...columns }` — optional override for pre-existing tables/schema, passed to `createPgAdapter(pool, schemaMapping)` / `createPgAdminRepository(pool, schemaMapping)`; `loadSchemaMappingFromFile(path)` loads one from a JSON file. Optional columns, unset by default: `assignments.active`, `grants.active`, `grants.orgId`; `ADMIN_UI_SCHEMA_MAPPING` sets all three (`active`, `active`, `org_id`) |
| `TableScopeDeclaration` | `{}` (no filter) or `{ org, department?, nullDepartmentIsShared? }`. A `department` without an `org` is rejected by the type and by `scopeWhere` (`ConfigError`, field `scopeWhere.decl.org`) |
| `Scope` | `{ orgId, wholeOrg, departmentIds }` |
| `EnforceContext` | `{ userId, orgId, ...anything else your app wants }` |
| `ExternalUser` | `{ id, email, name }` — what `syncUsers` expects per user from your identity provider |

Errors (`ConfigError`, `ForbiddenError`, `DuplicateAssignmentError`,
`InvalidReferenceError`, `DuplicateNameError`) are plain `Error` instances built by a
`createXError(...)` factory and identified with a matching `isXError(err)`
type guard (e.g. `createConfigError('pool')` / `isConfigError(err)`) — never
a class, never a framework-specific base. `DuplicateAssignmentError` is
thrown by `assignRole` when the exact (user, role, org, department)
assignment already exists — the adapter normalizes the backend's native
uniqueness error to this. `InvalidReferenceError` is thrown by
`assignRole`/`setGrants`/`copyAssignments` when a referenced `roleId`/
`moduleId`/`toUserId` was never registered — Postgres enforces this via
foreign keys, normalized from the raw constraint-violation error. `DuplicateNameError`
is thrown by `updateRole`/`updateDepartment` when the new name is already taken. Translating
any of these into a transport response (an HTTP 403, an RPC error) is your
app's job.

## Development

```sh
npm install
npm run lint         # eslint .
npm run format:check # prettier --check .
npm run typecheck
npm test     # needs a throwaway Postgres on
             # postgres://postgres:postgres@localhost:55432/access_control_test
             # (or set TEST_DATABASE_URL); e.g.:
             # docker run -d --name ac-test-pg -e POSTGRES_PASSWORD=postgres \
             #   -e POSTGRES_DB=access_control_test -p 55432:5432 postgres:16-alpine
npm run test:coverage  # same tests, plus a v8 coverage report + threshold gate (see vitest.config.ts)
npm run build
npm run db:generate    # after changing src/adapters/backends/pg-schema.ts, regenerates migrations/*.sql via drizzle-kit
npm run docs            # generates API reference (TypeDoc) from TSDoc comments into api-docs/ (gitignored, not published)
```

`npm run setup:hooks` installs a `pre-commit` hook (see
`scripts/install-git-hooks.mjs`) that runs lint + format check + typecheck +
tests before every commit in this repo — a manual, contributor-only step,
not run automatically by `npm install` (that would also fire for anyone
installing this package as a dependency, which has no use for it). It won't
overwrite a pre-commit hook you already have; it just warns if one exists.
`npm run lint:fix` / `npm run format` fix most issues automatically.

Internal cross-folder imports (`src/engine`, `src/admin`, `src/enforce`,
`src/shared`, `src/adapters`, `src/testing`) use a single `@/*` path alias
(mapped to `src/*` in `tsconfig.json`, mirrored by one `resolve.alias` entry
in `vitest.config.ts`) instead of relative `../../` paths.

## Releasing

A release starts when `staging` is merged into `main`, and is published only
from `main`, after the other maintainer approves it. Nobody tags by hand, and a
tag push publishes nothing. Only `@aniket-zap` and `@sudhanshu-zap` can approve a
release; the one whose merge started it cannot.

```sh
npm run release:dry-run            # every quality gate + `npm pack --dry-run`; changes nothing
npm run release:local              # every gate + a real tarball in .local-releases/
npm run release:prepare -- minor   # patch | minor | major | X.Y.Z
```

1. **Prepare.** `npm run release:prepare -- <bump>` needs a clean tree, a local
   `dev` equal to `origin/dev`, and entries under `## Unreleased` in
   `CHANGELOG.md`. It creates `release/vX.Y.Z` from `origin/dev`, bumps
   `package.json` and `package-lock.json`, rolls the changelog, commits those
   three files with a sign-off, pushes only that branch, and prints the
   `gh pr create --base dev` command. It never tags, pushes `dev`, `staging` or
   `main`, or publishes.
2. **Review.** Merge the release PR into `dev`, then a pull request from `dev`
   into `staging`, where it is reviewed and approved.
3. **Merge into `main`.** Merge a pull request from `staging` into `main`. The
   push to `main` starts the **Publish** workflow
   (`.github/workflows/publish.yml`), using `main`'s workflow and code.
4. **Approve.** Publish's `verify` job checks whether `main` holds an
   unpublished version (`scripts/publish-checks.mjs`). If `package.json`'s
   version is already on npm, the run ends with "nothing to release". Otherwise
   it refuses on a lockfile or changelog mismatch, a prerelease, a version not
   greater than the highest one already published, or a `vX.Y.Z` tag on another
   commit, then runs every quality gate, the license guard and
   the denylist scan of the tarball. The `publish` job then waits for **Approve
   and deploy** in the `npm-publish` environment. Once the other maintainer
   approves, it publishes that exact tarball to npmjs.org with provenance.
5. **Tag.** The `release` job creates the annotated tag `vX.Y.Z` on the
   published commit and the GitHub Release. If it fails after a publish, re-run
   the failed jobs in the same run: a re-run of `publish` finds the version on
   npm with the same tarball integrity and goes on, while a new run would stop
   at "nothing to release" with a warning naming the missing tag.

Operating notes:

- **Approve or reject a waiting release promptly.** Later pushes to `main` wait
  behind it, in order, and none is cancelled; its tarball is kept for 30 days.
- **Rejecting the approval fails the run.** The next push to `main` asks again
  for the same version. To abandon a version, release a new one with
  `release:prepare`.
- **Do not create `vX.Y.Z` tags by hand.** A tag on another commit blocks that
  release with a refusal that names it, and deleting it needs an admin, because
  the tag ruleset blocks deletion.
- **Keep skip markers out of pull requests into `main`.** `[skip ci]` and the
  like in the title or body would stop the merge commit from starting Publish,
  so the `branch-source` check fails such a pull request.

`node scripts/check-release-settings.mjs` reports, read-only, whether the
repository settings this flow relies on are in place: the tag ruleset, the
ruleset options on `dev`, `staging` and `main`, merge-commit-only promotions,
required checks, `CODEOWNERS`, the `npm-publish` environment, and no npm
credential outside it. It needs a token that can read the repository settings.

## Contributing and security

See `CONTRIBUTING.md` for the workflow and the DCO sign-off every commit
needs. Report vulnerabilities privately as described in `SECURITY.md`, not in
a public issue.

## License

Apache License 2.0. See `LICENSE` and `NOTICE`.

Copyright 2026 Zap Private Limited.
