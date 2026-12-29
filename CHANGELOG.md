# Changelog

All notable changes to this project are documented here. This project follows
[Semantic Versioning](https://semver.org/).

## Unreleased

## 0.1.0 — 2026-12-29

Initial release of `@zap-in/access` on npm, under the Apache-2.0 license. Requires Node.js 20 or later and, for the
Postgres features, PostgreSQL 15 or later. `pg` 8 or later is an optional peer dependency.

### Entry points

- `@zap-in/access` — the access checks, admin functions, policy management and SQL generators.
- `@zap-in/access/adapters/backends/pg` — the Postgres adapter and repositories.
- `@zap-in/access/testing` — `assertAllEndpointsMapped` and `assertAllTablesScoped`, coverage checks for your tests.

Each ships as ESM and CommonJS with type declarations. The core has no runtime dependencies.

### Added

- **Access checks:** `check` and `explain` (a deny with a reason), `enforce` for any transport, and `scopeWhere` to
  build a row filter from a table's scoping declaration. No matching row means no access.
- **Postgres adapter:** `createPgAdapter` and `createPgAdminRepository`, with an optional `schemaMapping` (including a
  `schema` name, or loaded with `loadSchemaMappingFromFile`) for existing tables. Another backend can implement
  `AccessRepository`.
- **Migrations** `0000` to `0003` in `migrations/`; apply them in filename order. `0003_admin_ui_gaps.sql` replaces the
  primary key of `grants` with a unique constraint that includes `org_id`.
- **Admin functions:** assign, revoke and copy role assignments; set and remove grants, optionally per organization;
  deactivate assignments, users and grants; rename roles and departments; sync users from an identity provider.
- **Role inheritance:** a role can have several parents. Its own grant for a department and module overrides what it
  would inherit, and admin status is never inherited.
- **Lists:** `orderBy` and `extraColumns` on the admin `list*` methods, and `extraColumns` when creating entities.
- **Audit columns:** `created_at`, `updated_at`, `created_by` and `updated_by` on the library's tables, with the caller
  bound by `withCallerIdentity`, `withCallerTransaction` or `setCallerIdentity`.
- **Row-level policies** (experimental, read-only): SQL generators for Postgres RLS, with policies stored as data.
- **User row policies** (experimental): per-user row-level security driven by a support table you own, filtering reads
  and, by default, writes.
- **Column-level masking** (experimental): a masked `<table>_secured` view, and `assertColumnsWritable` to check write
  permission before you write.
- **Module field catalog:** defined in code or stored in the database, to grant column access, row constraints and
  scopes by module.
- **Typed errors** as plain `Error` instances, each with a `create…Error` factory and an `is…Error` guard.

The generators only return SQL; review it and apply it yourself. See `README.md` and
`docs/Row & Column Security Integration.md`.

### Upgrading from a Git install

If you installed this library from Git before it was on npm:

- **Re-apply the generated SQL** from `generateRowPolicyBaseSql`, `generateRowPolicyTableSql`,
  `generateUserRowPolicyBaseSql` and `generateUserRowPolicyTableSql`. It fixes policies that could show rows they
  should hide.
- **Errors are no longer classes:** replace `instanceof ConfigError` and similar with the `is…Error` guards.
- **Removed:** the MongoDB and in-memory adapters, the Apollo and Express adapters, the CLI and `InvalidInputError`.
- **`scopeWhere` now throws `ConfigError`** on a malformed declaration instead of widening the filter, including a
  `department` restriction with no `org`.
- **`removeRoleParent` and `revokeRole` return a boolean.** Custom `AccessRepository` and `AdminRepository`
  implementations need the new methods.
