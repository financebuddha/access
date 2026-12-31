export * from '@/shared/types.js';
export * from '@/shared/errors.js';
export * from '@/engine/types.js';
export * from '@/engine/schema-mapping.js'; // includes loadSchemaMappingFromFile
export type { AccessRepository, CheckRow, ExplainRow } from '@/engine/repository.js';
/**
 * `AdminRepository` and its row types are defined here, but Postgres
 * implementations (`createPgAdminRepository`, `createPgAdapter`) are NOT exported from this root
 * entry point — import them from `@zap-in/access/adapters/backends/pg`.
 */
export type {
  AdminAssignment,
  AdminDepartment,
  AdminGrant,
  AdminModule,
  AdminOrg,
  AdminRepository,
  AdminRole,
  AdminUser,
  ExtraValues,
  ListOptions,
  ListOrderBy,
} from '@/engine/admin-repository.js';
export { AUDIT_COLUMNS } from '@/engine/admin-repository.js';
export { check } from '@/engine/check.js';
export { explain } from '@/engine/explain.js';
export { scopeWhere } from '@/engine/scope.js';
export * from '@/enforce/types.js';
export { enforce } from '@/enforce/enforce.js';
export {
  addRoleParent,
  assignRole,
  copyAssignments,
  listRoleAncestors,
  listRoleParents,
  removeGrant,
  removeRoleParent,
  revokeRole,
  setAssignmentActive,
  setGrantActive,
  setGrants,
  setUserAssignmentsActive,
  syncUsers,
  updateDepartment,
  updateRole,
} from '@/admin/admin.js';
export type { ExternalUser } from '@/admin/admin.js';
export type {
  AddRoleParentInput,
  AssignRoleInput,
  CopyAssignmentsInput,
  RemoveGrantInput,
  RemoveRoleParentInput,
  RevokeRoleInput,
  SetAssignmentActiveInput,
  SetGrantActiveInput,
  SetGrantsInput,
  SetUserAssignmentsActiveInput,
  UpdateDepartmentInput,
  UpdateRoleInput,
} from '@/admin/types.js';

// Caller identity, which fills the `created_by` / `updated_by` audit columns.
export { setCallerIdentity, withCallerTransaction } from '@/engine/row-policies/session.js';
export { createIdentityAwarePool, withCallerIdentity } from '@/engine/row-policies/async-pool.js';
export type { IdentityAwarePoolOptions } from '@/engine/row-policies/async-pool.js';
export type { RowPolicySessionConfig } from '@/engine/row-policies/types.js';
export type { CallerIdentity, PgExecutor, PgPoolLike } from '@/engine/row-policies/session.js';
