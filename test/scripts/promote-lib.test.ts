import { describe, expect, it } from 'vitest';

import { CHECKS, promotionProblems, type PromotionInput } from '../../scripts/promote-lib.mjs';

const GITHUB_ACTIONS_APP_ID = 15368;

const run = (id: number, name: string, conclusion: string, app = GITHUB_ACTIONS_APP_ID) => ({
  id,
  name,
  conclusion,
  app: { id: app },
});

function ready(): PromotionInput {
  return {
    pr: {
      state: 'OPEN',
      isDraft: false,
      baseRefName: 'main',
      headRefName: 'dev',
      headRefOid: 'abc',
      isCrossRepository: false,
      reviews: [{ author: { login: 'second' }, state: 'APPROVED', commit: { oid: 'abc' } }],
      author: { is_bot: false },
    },
    requiredChecks: CHECKS.map((context) => ({ context, integration_id: GITHUB_ACTIONS_APP_ID })),
    checkRuns: CHECKS.map((name, i) => run(i + 10, name, 'success')),
    compare: { status: 'ahead', behind_by: 0 },
    unresolvedThreads: 0,
    headMessage: 'feat: something',
    actor: 'first',
    lastPush: { after: 'abc', actor: 'first' },
    maintainers: ['first', 'second'],
  };
}

describe('promotionProblems', () => {
  it('allows an approved, green, fast-forward promotion', () => {
    expect(promotionProblems(ready())).toEqual([]);
  });

  it('lets a passing rerun replace an earlier failure', () => {
    const input = ready();
    input.checkRuns.push(run(1, 'test', 'failure'));
    expect(promotionProblems(input)).toEqual([]);
  });

  it('does not let a draft review replace a verdict', () => {
    const input = ready();
    input.pr.reviews.push({ author: { login: 'second' }, state: 'PENDING' });
    expect(promotionProblems(input)).toEqual([]);
    input.pr.reviews.unshift({ author: { login: 'third' }, state: 'CHANGES_REQUESTED' });
    input.pr.reviews.push({ author: { login: 'third' }, state: 'PENDING' });
    expect(promotionProblems(input)).toEqual(['a reviewer has requested changes']);
  });

  it.each<[string, (i: PromotionInput) => void, RegExp]>([
    ['a draft', (i) => (i.pr.isDraft = true), /not open and ready/],
    ['the wrong source', (i) => (i.pr.headRefName = 'feat/x'), /must come from dev/],
    ['a fork', (i) => (i.pr.isCrossRepository = true), /must come from dev/],
    ['dev as the target', (i) => (i.pr.baseRefName = 'dev'), /not a promotion target/],
    ['diverged branches', (i) => (i.compare = { status: 'diverged', behind_by: 1 }), /not a fast-forward/],
    [
      'an approval of an older commit',
      (i) => (i.pr.reviews = i.pr.reviews.map((r) => ({ ...r, commit: { oid: 'old' } }))),
      /no approval of/,
    ],
    ['a head that moved', (i) => (i.lastPush.after = 'def'), /moved/],
    ['an approval by the last pusher', (i) => (i.lastPush.actor = 'second'), /no approval of/],
    [
      'changes requested',
      (i) => i.pr.reviews.push({ author: { login: 'third' }, state: 'CHANGES_REQUESTED' }),
      /requested changes/,
    ],
    ['an open thread', (i) => (i.unresolvedThreads = 1), /unresolved review thread/],
    ['a missing check', (i) => i.checkRuns.pop(), /checks not green: branch-source/],
    [
      'a check that failed on rerun',
      (i) => i.checkRuns.push(run(99, 'test', 'failure')),
      /checks not green: test/,
    ],
    [
      'a check from another app',
      (i) => (i.checkRuns[0] = run(10, 'test', 'success', 1)),
      /checks not green: test/,
    ],
    [
      'a check the rules pin to no App',
      (i) => (i.requiredChecks[0] = { context: 'test' }),
      /checks not green: test/,
    ],
    [
      'a further check the rules require',
      (i) => i.requiredChecks.push({ context: 'extra', integration_id: GITHUB_ACTIONS_APP_ID }),
      /checks not green: extra/,
    ],
    ['a runner who is not a maintainer', (i) => (i.actor = 'third'), /not a maintainer/],
    ['a pull request opened by a bot', (i) => (i.pr.author.is_bot = true), /a bot opened/],
    ['a skip marker', (i) => (i.headMessage = 'chore: x [skip ci]'), /skip marker/],
  ])('refuses %s', (_name, change, message) => {
    const input = ready();
    change(input);
    const found = promotionProblems(input);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(message);
  });
});
