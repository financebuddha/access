/**
 * `SET` list and parameters for the fields a caller passed (`undefined` is left
 * out), so that concurrent updates of different fields do not undo one another.
 * Parameters start at `$2`; `$1` is the row id.
 */
export function partialSet(fields: [column: string, value: unknown, cast?: string][]) {
  const given = fields.filter(([, value]) => value !== undefined);
  return {
    set: given.map(([column, , cast], i) => `${column} = $${String(i + 2)}${cast ?? ''}`).join(', '),
    values: given.map(([, value]) => value),
  };
}
