import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  evaluateSettings,
  type Ruleset,
  type SettingsSnapshot,
} from '../../scripts/release-settings-lib.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(here, '..', '..', 'scripts', 'check-release-settings.mjs');
const MAINTAINERS = ['octo-maintainer', 'second-maintainer'];
const CI_CHECKS = ['test', 'denylist', 'install-smoke', 'example-smoke'];

const APP_ID = 42;

type Rule = NonNullable<Ruleset['rules']>[number];

function pullRequest(allowed: string[]): Rule {
  return {
    type: 'pull_request',
    parameters: {
      require_last_push_approval: true,
      required_review_thread_resolution: true,
      require_code_owner_review: true,
      dismiss_stale_reviews_on_push: true,
      allowed_merge_methods: allowed,
    },
  };
}

function requiredChecks(contexts: string[]): Rule {
  return {
    type: 'required_status_checks',
    parameters: { required_status_checks: contexts.map((context) => ({ context, integration_id: 15368 })) },
  };
}

function snapshot(owners: string[] = MAINTAINERS): SettingsSnapshot {
  const at = owners.map((o) => `@${o}`).join(' ');
  return {
    repository: {
      ok: true,
      data: {
        default_branch: 'main',
        allow_merge_commit: true,
        allow_squash_merge: true,
        allow_rebase_merge: true,
      },
    },
    rulesets: {
      ok: true,
      data: [
        {
          name: 'linear-history',
          target: 'branch',
          enforcement: 'active',
          bypass_actors: [],
          conditions: {
            ref_name: { include: ['refs/heads/dev', 'refs/heads/main'], exclude: [] },
          },
          rules: [{ type: 'deletion' }, { type: 'non_fast_forward' }, { type: 'required_linear_history' }],
        },
        {
          name: 'release-tags',
          target: 'tag',
          enforcement: 'active',
          conditions: { ref_name: { include: ['refs/tags/v*'], exclude: [] } },
          rules: [{ type: 'update' }, { type: 'deletion' }],
        },
        {
          name: 'dev-protection',
          bypass_actors: [],
          target: 'branch',
          enforcement: 'active',
          conditions: { ref_name: { include: ['refs/heads/dev'], exclude: [] } },
          rules: [pullRequest(['rebase']), requiredChecks(CI_CHECKS)],
        },
        {
          name: 'main-restrict-updates',
          bypass_actors: [{ actor_type: 'Integration', actor_id: APP_ID }],
          target: 'branch',
          enforcement: 'active',
          conditions: { ref_name: { include: ['refs/heads/main'], exclude: [] } },
          rules: [{ type: 'update' }],
        },
        {
          name: 'default-protection',
          bypass_actors: [],
          target: 'branch',
          enforcement: 'active',
          conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
          rules: [pullRequest(['rebase']), requiredChecks([...CI_CHECKS, 'branch-source'])],
        },
      ],
    },
    workflowPermissions: { ok: true, data: { can_approve_pull_request_reviews: false } },
    codeowners: {
      ok: true,
      data: `# Release path\n/.github/ ${at}\n/scripts/ ${at}\n/package.json ${at}\n/package-lock.json ${at}\n`,
    },
    environment: {
      ok: true,
      data: {
        can_admins_bypass: false,
        deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
        protection_rules: [
          {
            type: 'required_reviewers',
            prevent_self_review: true,
            reviewers: owners.map((login) => ({ type: 'User' as const, reviewer: { login } })),
          },
        ],
      },
    },
    branchPolicies: { ok: true, data: { branch_policies: [{ name: 'main', type: 'branch' }] } },
    secrets: { ok: true, data: { secrets: [{ name: 'ZG_DENYLIST' }] } },
    organizationSecrets: { ok: true, data: { secrets: [] } },
    promotionPolicies: { ok: true, data: { branch_policies: [{ name: 'main', type: 'branch' }] } },
  };
}

function failures(s: SettingsSnapshot): string[] {
  return evaluateSettings(s, { maintainers: MAINTAINERS, promotionAppId: APP_ID })
    .filter((r) => !r.ok)
    .map((r) => `${r.check} — ${r.detail}`);
}

/** Deep copy so a case can change one field of the passing snapshot. */
function variant(change: (s: SettingsSnapshot) => void): SettingsSnapshot {
  const s = structuredClone(snapshot());
  change(s);
  return s;
}

function data<T>(read: { ok: boolean; data?: T }): T {
  if (!read.ok || read.data === undefined) throw new Error('fixture read is not ok');
  return read.data;
}

function ruleset(s: SettingsSnapshot, name: string): Ruleset {
  const r = data(s.rulesets).find((x) => x.name === name);
  if (!r) throw new Error(`no ruleset ${name}`);
  return r;
}

/** The pull_request rule's parameters of a named ruleset, for editing. */
function prParams(s: SettingsSnapshot, name: string): Record<string, unknown> {
  const p = ruleset(s, name).rules?.find((r) => r.type === 'pull_request')?.parameters;
  if (!p) throw new Error(`no pull_request rule in ${name}`);
  return p;
}

describe('evaluateSettings', () => {
  it('passes every check on the designed settings', () => {
    const results = evaluateSettings(snapshot(), { maintainers: MAINTAINERS, promotionAppId: APP_ID });
    expect(results).toHaveLength(10);
    expect(results.filter((r) => !r.ok)).toEqual([]);
  });

  it.each<[string, (s: SettingsSnapshot) => void, RegExp]>([
    [
      'tag ruleset without the deletion rule',
      (s) => {
        ruleset(s, 'release-tags').rules = [{ type: 'update' }];
      },
      /tag ruleset .* no active tag ruleset on refs\/tags\/v\* with update and deletion rules/,
    ],
    [
      'tag ruleset only evaluated',
      (s) => {
        ruleset(s, 'release-tags').enforcement = 'evaluate';
      },
      /no active tag ruleset/,
    ],
    [
      'Actions allowed to approve',
      (s) => {
        s.workflowPermissions = { ok: true, data: { can_approve_pull_request_reviews: true } };
      },
      /cannot approve pull requests — can_approve_pull_request_reviews is true/,
    ],
    [
      'main without last-push approval',
      (s) => {
        prParams(s, 'default-protection').require_last_push_approval = false;
      },
      /missing: main \(require_last_push_approval\)$/,
    ],
    [
      'main without code-owner review (resolved through ~DEFAULT_BRANCH)',
      (s) => {
        prParams(s, 'default-protection').require_code_owner_review = false;
      },
      /missing: main \(require_code_owner_review\)$/,
    ],
    [
      'main allowing merge commits',
      (s) => {
        prParams(s, 'default-protection').allowed_merge_methods = ['merge', 'rebase'];
      },
      /main allows \[merge, rebase\], expected \[rebase\]/,
    ],
    [
      'main with no merge-method limit, inheriting the repository settings',
      (s) => {
        delete prParams(s, 'default-protection').allowed_merge_methods;
      },
      /main allows \[merge, squash, rebase\], expected \[rebase\]/,
    ],
    [
      'linear history that someone can bypass',
      (s) => {
        ruleset(s, 'linear-history').bypass_actors = [{ actor_type: 'RepositoryRole' }];
      },
      /dev can lose deletion, non_fast_forward, required_linear_history/,
    ],
    [
      'main not requiring branch-source',
      (s) => {
        const rules = ruleset(s, 'default-protection').rules ?? [];
        rules[1] = requiredChecks(CI_CHECKS);
      },
      /not required: main \(branch-source\)$/,
    ],
    [
      'main missing a CI check',
      (s) => {
        const rules = ruleset(s, 'default-protection').rules ?? [];
        rules[1] = requiredChecks(['test', 'denylist', 'install-smoke', 'branch-source']);
      },
      /not required: main \(example-smoke\)$/,
    ],
    [
      'CODEOWNERS with a third owner',
      (s) => {
        s.codeowners = {
          ok: true,
          data: data(s.codeowners).replace('/scripts/ @', '/scripts/ @someone-else @'),
        };
      },
      /wrong or missing owners for: \/scripts\/$/,
    ],
    [
      'CODEOWNERS overridden by a later catch-all line',
      (s) => {
        s.codeowners = { ok: true, data: `${data(s.codeowners)}* @someone-else\n` };
      },
      /wrong or missing owners for: \/\.github\/ \/scripts\/ \/package\.json \/package-lock\.json/,
    ],
    [
      'missing environment',
      (s) => {
        s.environment = { ok: false, status: 404, message: 'Not Found' };
      },
      /environment npm-publish does not exist/,
    ],
    [
      'environment open to all branches',
      (s) => {
        data(s.environment).deployment_branch_policy = null;
      },
      /deployment branches are not limited/,
    ],
    [
      'environment on dev',
      (s) => {
        s.branchPolicies = { ok: true, data: { branch_policies: [{ name: 'dev', type: 'branch' }] } };
      },
      /policies are \[branch:dev\], expected \[branch:main\]/,
    ],
    [
      'administrators allowed to bypass (GitHub default)',
      (s) => {
        delete data(s.environment).can_admins_bypass;
      },
      /administrators can bypass the approval \(can_admins_bypass is undefined\)/,
    ],
    [
      'self-review allowed',
      (s) => {
        const rule = data(s.environment).protection_rules?.[0];
        if (rule) rule.prevent_self_review = false;
      },
      /self-review is not prevented/,
    ],
    [
      'a repository npm secret',
      (s) => {
        s.secrets = { ok: true, data: { secrets: [{ name: 'ZG_DENYLIST' }, { name: 'NPM_TOKEN' }] } };
      },
      /repository secrets NPM_TOKEN/,
    ],
    [
      'a 403 reading the Actions settings',
      (s) => {
        s.workflowPermissions = { ok: false, status: 403, message: 'Resource not accessible by integration' };
      },
      /could not read Actions workflow permissions \(403: Resource not accessible/,
    ],
  ])('fails one check for %s', (_name, change, message) => {
    const found = failures(variant(change));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(message);
  });

  const appBypass = [{ actor_type: 'Integration', actor_id: 42 }];
  const failingWith = (s: ReturnType<typeof variant>, promotionAppId: number | null) =>
    evaluateSettings(s, { maintainers: MAINTAINERS, promotionAppId }).filter((r) => !r.ok);

  it.each([
    ['repository admins', 'RepositoryRole', 5],
    ['organization admins', 'OrganizationAdmin', 1],
  ])('rejects a bypass by %s on main', (_name, actor_type, actor_id) => {
    const s = variant((v) => (ruleset(v, 'default-protection').bypass_actors = [{ actor_type, actor_id }]));
    const found = failingWith(s, 42);
    expect(found).toHaveLength(3);
    expect(found.map((r) => r.detail).join()).toContain('more than the promotion App can bypass');
  });

  it('accepts a bypass by the configured promotion App on main', () => {
    const s = variant((v) => (ruleset(v, 'default-protection').bypass_actors = appBypass));
    expect(failingWith(s, 42)).toEqual([]);
  });

  it.each<[string, string, number | null]>([
    ['no App is configured', 'default-protection', null],
    ['it is another App', 'default-protection', 7],
    ['the ruleset covers dev', 'dev-protection', 42],
  ])('rejects the App bypass when %s', (_name, target, promotionAppId) => {
    const s = variant((v) => (ruleset(v, target).bypass_actors = appBypass));
    expect(failingWith(s, promotionAppId)).not.toEqual([]);
  });

  /** The organisation's default branch rule: it has wide exceptions and weaker options. */
  function withOrgRule(defaultBranch: string, change?: (s: SettingsSnapshot) => void) {
    return variant((s) => {
      data(s.repository).default_branch = defaultBranch;
      // The repository's own rules name their branch, as the live ones do.
      ruleset(s, 'default-protection').conditions = { ref_name: { include: ['refs/heads/main'] } };
      data(s.rulesets).push({
        name: 'org-default-protection',
        target: 'branch',
        enforcement: 'active',
        bypass_actors: [
          { actor_type: 'OrganizationAdmin', actor_id: 1 },
          { actor_type: 'RepositoryRole', actor_id: 5 },
        ],
        conditions: { ref_name: { include: ['~DEFAULT_BRANCH'] } },
        rules: [{ type: 'deletion' }, { type: 'non_fast_forward' }, pullRequest(['merge', 'rebase'])],
      });
      change?.(s);
    });
  }

  it.each(['main', 'dev'])(
    'passes beside the organisation rule when the default branch is %s',
    (defaultBranch) => {
      expect(failures(withOrgRule(defaultBranch))).toEqual([]);
    }
  );

  it.each(['main', 'dev'])(
    'does not let the organisation rule stand in for a missing one (default %s)',
    (defaultBranch) => {
      const found = failures(
        withOrgRule(defaultBranch, (s) => {
          const name = defaultBranch === 'main' ? 'default-protection' : 'dev-protection';
          const own = ruleset(s, name);
          own.rules = (own.rules ?? []).filter((r) => r.type !== 'pull_request');
        })
      );
      expect(found.join()).toContain(`missing: ${defaultBranch}`);
      expect(found.join()).toContain(`"org-default-protection" on ${defaultBranch}`);
    }
  );

  it('fails when nothing stops the merge button on main', () => {
    const s = variant((v) => (ruleset(v, 'main-restrict-updates').enforcement = 'disabled'));
    expect(failures(s).join()).toContain('no restrict-updates rule');
  });

  it.each<[string, (s: SettingsSnapshot) => void, string]>([
    [
      'the promotion environment allows dev',
      (s) => data(s.promotionPolicies).branch_policies?.push({ name: 'dev', type: 'branch' }),
      'expected [branch:main]',
    ],
    [
      'the key is a repository secret',
      (s) => data(s.secrets).secrets?.push({ name: 'PROMOTION_APP_PRIVATE_KEY' }),
      'also a secret of the repository',
    ],
    [
      'the key is an organization secret',
      (s) => data(s.organizationSecrets).secrets?.push({ name: 'PROMOTION_APP_PRIVATE_KEY' }),
      'also a secret of the organization',
    ],
  ])('fails when %s', (_name, change, message) => {
    expect(failures(variant(change)).join()).toContain(message);
  });

  it('fails the five ruleset checks when rulesets cannot be read', () => {
    const found = failures(
      variant((s) => {
        s.rulesets = { ok: false, status: 403, message: 'Must have admin rights' };
      })
    );
    expect(found).toHaveLength(5);
    for (const f of found) expect(f).toContain('could not read rulesets (403');
  });

  it('fails the four branch-ruleset checks when the repository cannot be read', () => {
    const found = failures(
      variant((s) => {
        s.repository = { ok: false, status: 404, message: 'Not Found' };
      })
    );
    expect(found).toHaveLength(4);
    for (const f of found) expect(f).toContain('could not read the repository (404');
  });

  it('fails the environment check when reviewers differ from the maintainers', () => {
    const found = evaluateSettings(snapshot(), { maintainers: ['octo-maintainer'] }).filter((r) => !r.ok);
    expect(found.map((r) => r.detail).join('\n')).toContain('expected [octo-maintainer]');
  });
});

describe('scripts/check-release-settings.mjs --snapshot', () => {
  function runWith(s: SettingsSnapshot): { status: number | null; out: string } {
    const dir = mkdtempSync(path.join(tmpdir(), 'zg-settings-'));
    try {
      const file = path.join(dir, 'snapshot.json');
      writeFileSync(file, JSON.stringify(s));
      const r = spawnSync(process.execPath, [SCRIPT, '--snapshot', file], { encoding: 'utf8' });
      return { status: r.status, out: r.stdout + r.stderr };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('exits 1 and prints PASS and FAIL lines for the configured maintainers', () => {
    // The script's own maintainer list is not the fixture's, so the owner checks fail.
    const r = runWith(snapshot());
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/^PASS {2}tag ruleset/m);
    expect(r.out).toMatch(/^FAIL {2}CODEOWNERS assigns/m);
    expect(r.out).toContain('7 passed, 3 failed');
  });

  it('exits 2 when an option has no value', () => {
    const r = spawnSync(process.execPath, [SCRIPT, '--snapshot'], { encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--snapshot needs a value');
  });
});
