import { describe, expect, it } from 'vitest';
import { scopeWhere } from '@/engine/scope.js';
import { isConfigError } from '@/shared/errors.js';

const scope = { orgId: 'o', wholeOrg: false, departmentIds: ['d'] };
const run = (decl: unknown) => scopeWhere(scope, decl as never, 't', 1);

describe('scopeWhere with a declaration it does not understand', () => {
  it.each([
    ['a mistyped key', { orgColumn: 'org_id' }],
    ['wrong capitals', { Org: 'org_id', Department: 'department_id' }],
    ['a misspelled key beside a right one', { org: 'org_id', departmnet: 'department_id' }],
    ['a string', 'org_id'],
    ['an array', []],
    ['null', null],
  ])('refuses %s instead of returning an unfiltered TRUE', (_name, decl) => {
    let thrown: unknown;
    try {
      run(decl);
    } catch (err) {
      thrown = err;
    }
    expect(isConfigError(thrown)).toBe(true);
  });

  it('still allows the empty declaration', () => {
    expect(run({})).toEqual({ sql: 'TRUE', params: [] });
  });
});
