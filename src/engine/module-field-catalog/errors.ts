/**
 * Thrown by a `ModuleFieldCatalogRepository`'s `createEntry` when the exact
 * `(moduleKey, fieldKey)` pair already has a stored catalog entry. Every
 * shipped adapter normalizes its backend's native uniqueness error to this,
 * same discipline as {@link DuplicateAssignmentError}.
 */
export interface DuplicateCatalogEntryError extends Error {
  name: 'DuplicateCatalogEntryError';
  moduleKey: string;
  fieldKey: string;
  cause?: unknown;
}

/**
 * Creates a {@link DuplicateCatalogEntryError}.
 * @example
 * try {
 *   await createModuleFieldCatalogEntry(repo, { moduleKey, fieldKey, tableName, columnName });
 * } catch (err) {
 *   if (isDuplicateCatalogEntryError(err)) {
 *     console.log(err.moduleKey, err.fieldKey);
 *   }
 * }
 */
export function createDuplicateCatalogEntryError(
  moduleKey: string,
  fieldKey: string,
  cause?: unknown
): DuplicateCatalogEntryError {
  const err = new Error(
    `Catalog entry already exists for module "${moduleKey}", field "${fieldKey}"`,
    cause !== undefined ? { cause } : undefined
  ) as DuplicateCatalogEntryError;
  err.name = 'DuplicateCatalogEntryError';
  err.moduleKey = moduleKey;
  err.fieldKey = fieldKey;
  err.cause = cause;
  return err;
}

export function isDuplicateCatalogEntryError(err: unknown): err is DuplicateCatalogEntryError {
  return err instanceof Error && err.name === 'DuplicateCatalogEntryError';
}
