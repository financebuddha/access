/**
 * Pure evaluation of the repository settings the release path relies on.
 *
 * `evaluateSettings(snapshot, options)` takes what `check-release-settings.mjs`
 * read from the GitHub API and returns one `{ check, ok, detail }` per check.
 * No I/O. Each snapshot field is a read result:
 *   { ok: true, data } | { ok: false, status, message }
 * A failed read is a failed check whose detail says what could not be read.
 */

export const RELEASE_PATHS = ['/.github/', '/scripts/', '/package.json', '/package-lock.json'];
export const ENVIRONMENT = 'npm-publish';
/** Holds the promotion App's key. */
export const PROMOTION_ENVIRONMENT = 'promotion';
export const PROMOTION_KEY = 'PROMOTION_APP_PRIVATE_KEY';
/** The only branch the release runs on (`dev` -> `main`). */
export const RELEASE_BRANCH = 'main';
const PROTECTED_BRANCHES = ['dev', 'main'];
/** Branches released by fast-forward; only the promotion App may bypass rules there. */
const PROMOTION_BRANCHES = ['main'];
/** Rules that keep history linear; nobody may bypass them. */
const HISTORY_RULES = ['deletion', 'non_fast_forward', 'required_linear_history'];
/** Status checks each promotion branch must require. */
export const REQUIRED_CHECKS = {
  main: ['test', 'denylist', 'install-smoke', 'example-smoke', 'branch-source'],
};

function unreadable(what, read) {
  return `could not read ${what} (${read.status ?? 'error'}: ${read.message ?? 'unknown'})`;
}

function sameSet(a, b) {
  const x = [...new Set(a)].sort();
  const y = [...new Set(b)].sort();
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

/** True when a ruleset's ref conditions cover `ref`; `~DEFAULT_BRANCH` is resolved to `defaultBranch`. */
function includes(ruleset, ref, defaultBranch) {
  const resolve = (pattern) => (pattern === '~DEFAULT_BRANCH' ? `refs/heads/${defaultBranch}` : pattern);
  const include = (ruleset.conditions?.ref_name?.include ?? []).map(resolve);
  const exclude = (ruleset.conditions?.ref_name?.exclude ?? []).map(resolve);
  return (include.includes(ref) || include.includes('~ALL')) && !exclude.includes(ref);
}

/** Active branch rulesets that apply to `branch`. GitHub enforces all of them together. */
function covering(rulesets, branch, defaultBranch) {
  return rulesets.filter(
    (r) =>
      r.target === 'branch' &&
      r.enforcement === 'active' &&
      includes(r, `refs/heads/${branch}`, defaultBranch)
  );
}

/**
 * The rulesets whose rules really hold on `branch`: no bypass actor at all, or,
 * on the promotion branch, only the promotion App. An unreadable bypass list
 * does not count. GitHub enforces overlapping rulesets together, so a ruleset
 * with a wider bypass (such as the organisation's default branch rule) is no
 * problem in itself: it is just not relied on for anything.
 */
function enforced(rulesets, branch, defaultBranch, promotionAppId) {
  const isPromotionApp = (a) =>
    PROMOTION_BRANCHES.includes(branch) &&
    a.actor_type === 'Integration' &&
    promotionAppId != null &&
    a.actor_id === promotionAppId;
  return covering(rulesets, branch, defaultBranch).filter(
    (r) => Array.isArray(r.bypass_actors) && r.bypass_actors.every(isPromotionApp)
  );
}

/** Names the rulesets left out of a failed check, so the cause can be seen. */
function ignored(rulesets, branches, defaultBranch, appId) {
  const names = branches.flatMap((branch) => {
    const holding = enforced(rulesets, branch, defaultBranch, appId);
    return covering(rulesets, branch, defaultBranch)
      .filter((r) => r.bypass_actors?.length > 0 && !holding.includes(r))
      .map((r) => `"${r.name}" on ${branch}`);
  });
  return names.length === 0
    ? ''
    : `; not counted, as more than the promotion App can bypass: ${names.join(', ')}`;
}

function rulesOf(rulesets, type) {
  return rulesets.flatMap((r) => (r.rules ?? []).filter((rule) => rule.type === type));
}

function ruleTypes(ruleset) {
  return (ruleset.rules ?? []).map((r) => r.type);
}

function checkTagRuleset(read) {
  const check = 'tag ruleset on refs/tags/v* blocks update and deletion';
  if (!read.ok) return { check, ok: false, detail: unreadable('rulesets', read) };
  const found = read.data.find(
    (r) =>
      r.target === 'tag' &&
      r.enforcement === 'active' &&
      includes(r, 'refs/tags/v*', null) &&
      ['update', 'deletion'].every((t) => ruleTypes(r).includes(t))
  );
  return found
    ? { check, ok: true, detail: `ruleset "${found.name}"` }
    : {
        check,
        ok: false,
        detail: 'no active tag ruleset on refs/tags/v* with update and deletion rules',
      };
}

function checkActionsApproval(read) {
  const check = 'GitHub Actions cannot approve pull requests';
  if (!read.ok) return { check, ok: false, detail: unreadable('Actions workflow permissions', read) };
  const ok = read.data.can_approve_pull_request_reviews === false;
  return {
    check,
    ok,
    detail: `can_approve_pull_request_reviews is ${read.data.can_approve_pull_request_reviews}`,
  };
}

function checkBranchRulesets(read, repoRead, appId) {
  const check =
    'dev and main require last-push approval, thread resolution, code-owner review and stale-review dismissal';
  if (!read.ok) return { check, ok: false, detail: unreadable('rulesets', read) };
  if (!repoRead.ok) return { check, ok: false, detail: unreadable('the repository', repoRead) };
  const defaultBranch = repoRead.data.default_branch;
  const options = [
    'require_last_push_approval',
    'required_review_thread_resolution',
    'require_code_owner_review',
    'dismiss_stale_reviews_on_push',
  ];
  const missing = PROTECTED_BRANCHES.flatMap((branch) => {
    const params = rulesOf(enforced(read.data, branch, defaultBranch, appId), 'pull_request').map(
      (r) => r.parameters ?? {}
    );
    const off = options.filter((o) => !params.some((p) => p[o] === true));
    return off.length === 0 ? [] : [`${branch} (${off.join(', ')})`];
  });
  return missing.length === 0
    ? { check, ok: true, detail: 'both branches' }
    : {
        check,
        ok: false,
        detail: `missing: ${missing.join('; ')}${ignored(read.data, PROTECTED_BRANCHES, defaultBranch, appId)}`,
      };
}

function checkMergeMethods(read, repoRead, appId) {
  const check = 'dev and main are rebase-only, with linear history that nobody can bypass';
  if (!read.ok) return { check, ok: false, detail: unreadable('rulesets', read) };
  if (!repoRead.ok) return { check, ok: false, detail: unreadable('the repository', repoRead) };
  const repo = repoRead.data;
  const repoAllowed = [
    ...(repo.allow_merge_commit ? ['merge'] : []),
    ...(repo.allow_squash_merge ? ['squash'] : []),
    ...(repo.allow_rebase_merge ? ['rebase'] : []),
  ];
  const wrong = PROTECTED_BRANCHES.flatMap((branch) => {
    const applying = covering(read.data, branch, repo.default_branch);
    const holding = enforced(read.data, branch, repo.default_branch, appId);
    // The methods a pull request can use: the repository's, narrowed by every ruleset that holds.
    const allowed = rulesOf(holding, 'pull_request')
      .map((r) => r.parameters?.allowed_merge_methods)
      .filter(Array.isArray)
      .reduce((acc, methods) => acc.filter((m) => methods.includes(m)), repoAllowed);
    const unbypassable = applying.filter((r) => r.bypass_actors?.length === 0).flatMap(ruleTypes);
    const absent = HISTORY_RULES.filter((t) => !unbypassable.includes(t));
    return [
      ...(sameSet(allowed, ['rebase'])
        ? []
        : [`${branch} allows [${allowed.join(', ')}], expected [rebase]`]),
      ...(absent.length === 0 ? [] : [`${branch} can lose ${absent.join(', ')}`]),
    ];
  });
  return wrong.length === 0
    ? { check, ok: true, detail: 'both branches' }
    : {
        check,
        ok: false,
        detail: `${wrong.join('; ')}${ignored(read.data, PROTECTED_BRANCHES, repo.default_branch, appId)}`,
      };
}

function checkRequiredChecks(read, repoRead, appId) {
  const check = 'main requires branch-source and the four CI checks';
  if (!read.ok) return { check, ok: false, detail: unreadable('rulesets', read) };
  if (!repoRead.ok) return { check, ok: false, detail: unreadable('the repository', repoRead) };
  const missing = Object.entries(REQUIRED_CHECKS).flatMap(([branch, want]) => {
    const have = rulesOf(
      enforced(read.data, branch, repoRead.data.default_branch, appId),
      'required_status_checks'
    )
      .flatMap((r) => r.parameters?.required_status_checks ?? [])
      .map((c) => c.context);
    const absent = want.filter((c) => !have.includes(c));
    return absent.length === 0 ? [] : [`${branch} (${absent.join(', ')})`];
  });
  return missing.length === 0
    ? { check, ok: true, detail: 'all required' }
    : {
        check,
        ok: false,
        detail: `not required: ${missing.join('; ')}${ignored(read.data, Object.keys(REQUIRED_CHECKS), repoRead.data.default_branch, appId)}`,
      };
}

/** True when a CODEOWNERS pattern covers the given release path. */
function covers(pattern, path) {
  if (pattern === path || pattern === '*' || pattern === '**' || pattern === '/**') return true;
  return pattern.endsWith('/') && path.startsWith(pattern);
}

function checkCodeowners(read, maintainers) {
  const check = `CODEOWNERS assigns the release paths to ${maintainers.map((m) => `@${m}`).join(' ')}`;
  if (!read.ok) return { check, ok: false, detail: unreadable('.github/CODEOWNERS', read) };
  const entries = read.data
    .split('\n')
    .map((line) => line.replace(/#.*$/, '').trim())
    .filter(Boolean)
    .map((line) => {
      const [pattern = '', ...owners] = line.split(/\s+/);
      return { pattern, owners };
    });
  const want = maintainers.map((m) => `@${m}`);
  const wrong = RELEASE_PATHS.filter((path) => {
    // The last matching line wins, as on GitHub.
    const last = entries.filter((e) => covers(e.pattern, path)).at(-1);
    return !last || !sameSet(last.owners, want);
  });
  return wrong.length === 0
    ? { check, ok: true, detail: RELEASE_PATHS.join(' ') }
    : { check, ok: false, detail: `wrong or missing owners for: ${wrong.join(' ')}` };
}

function checkEnvironment(envRead, policiesRead, maintainers) {
  const check = `${ENVIRONMENT} environment allows only ${RELEASE_BRANCH}, needs a maintainer's approval, prevents self-review and admin bypass`;
  if (!envRead.ok) {
    const detail =
      envRead.status === 404
        ? `environment ${ENVIRONMENT} does not exist`
        : unreadable(`environment ${ENVIRONMENT}`, envRead);
    return { check, ok: false, detail };
  }
  const problems = [];
  const policy = envRead.data.deployment_branch_policy;
  if (!policy || policy.custom_branch_policies !== true || policy.protected_branches !== false) {
    problems.push('deployment branches are not limited to a custom list');
  } else if (!policiesRead.ok) {
    problems.push(unreadable('deployment branch policies', policiesRead));
  } else {
    const names = (policiesRead.data.branch_policies ?? []).map((p) => `${p.type ?? 'branch'}:${p.name}`);
    if (!sameSet(names, [`branch:${RELEASE_BRANCH}`])) {
      problems.push(`deployment policies are [${names.join(', ')}], expected [branch:${RELEASE_BRANCH}]`);
    }
  }
  if (envRead.data.can_admins_bypass !== false) {
    problems.push(
      `administrators can bypass the approval (can_admins_bypass is ${envRead.data.can_admins_bypass})`
    );
  }
  const reviewers = (envRead.data.protection_rules ?? []).find((r) => r.type === 'required_reviewers');
  if (!reviewers) {
    problems.push('no required reviewers');
  } else {
    if (reviewers.prevent_self_review !== true) problems.push('self-review is not prevented');
    const logins = (reviewers.reviewers ?? []).map((r) =>
      r.type === 'User' ? r.reviewer?.login : `team:${r.reviewer?.slug}`
    );
    if (!sameSet(logins, maintainers))
      problems.push(`reviewers are [${logins.join(', ')}], expected [${maintainers.join(', ')}]`);
  }
  return problems.length === 0
    ? { check, ok: true, detail: 'as designed' }
    : { check, ok: false, detail: problems.join('; ') };
}

function checkSecrets(read) {
  const check = 'no repository secret holds an npm credential';
  if (!read.ok) return { check, ok: false, detail: unreadable('repository secret names', read) };
  const npm = (read.data.secrets ?? []).map((s) => s.name).filter((n) => /npm/i.test(n));
  return npm.length === 0
    ? { check, ok: true, detail: 'none' }
    : {
        check,
        ok: false,
        detail: `repository secrets ${npm.join(', ')}; keep the npm credential in ${ENVIRONMENT}`,
      };
}

function checkUpdateRestriction(read, repoRead, appId) {
  const check = `only the promotion App can update ${RELEASE_BRANCH}`;
  if (!read.ok) return { check, ok: false, detail: unreadable('rulesets', read) };
  if (!repoRead.ok) return { check, ok: false, detail: unreadable('the repository', repoRead) };
  // Without this rule the merge button can rewrite a promotion onto main.
  const restricted = enforced(read.data, RELEASE_BRANCH, repoRead.data.default_branch, appId).some(
    (r) => r.bypass_actors.length > 0 && (r.rules ?? []).some((rule) => rule.type === 'update')
  );
  return restricted
    ? { check, ok: true, detail: 'restrict-updates rule' }
    : { check, ok: false, detail: 'no restrict-updates rule that only the promotion App bypasses' };
}

function checkPromotionKey(policiesRead, secretsRead, orgSecretsRead) {
  const check = `the promotion key is only in the ${PROMOTION_ENVIRONMENT} environment, which allows only ${RELEASE_BRANCH}`;
  const problems = [];
  if (!policiesRead.ok) problems.push(unreadable(`${PROMOTION_ENVIRONMENT} branch policies`, policiesRead));
  else {
    const names = (policiesRead.data.branch_policies ?? []).map((p) => `${p.type ?? 'branch'}:${p.name}`);
    if (!sameSet(names, [`branch:${RELEASE_BRANCH}`]))
      problems.push(`deployment policies are [${names.join(', ')}], expected [branch:${RELEASE_BRANCH}]`);
  }
  for (const [where, read] of [
    ['repository', secretsRead],
    ['organization', orgSecretsRead],
  ]) {
    if (!read.ok) problems.push(unreadable(`${where} secret names`, read));
    else if ((read.data.secrets ?? []).some((s) => s.name === PROMOTION_KEY))
      problems.push(`${PROMOTION_KEY} is also a secret of the ${where}`);
  }
  return problems.length === 0
    ? { check, ok: true, detail: 'as designed' }
    : { check, ok: false, detail: problems.join('; ') };
}

/**
 * One result per release-path setting.
 *
 * @param snapshot `{ repository, rulesets, workflowPermissions, codeowners, environment, branchPolicies, secrets, organizationSecrets,
 *   promotionPolicies }`
 * @param options `{ maintainers: string[], promotionAppId?: number | null }` GitHub logins that own the release
 *   path, and the ID of the only App allowed to bypass the promotion branch's rules
 */
export function evaluateSettings(snapshot, options) {
  const { maintainers, promotionAppId = null } = options;
  return [
    checkTagRuleset(snapshot.rulesets),
    checkActionsApproval(snapshot.workflowPermissions),
    checkBranchRulesets(snapshot.rulesets, snapshot.repository, promotionAppId),
    checkMergeMethods(snapshot.rulesets, snapshot.repository, promotionAppId),
    checkRequiredChecks(snapshot.rulesets, snapshot.repository, promotionAppId),
    checkCodeowners(snapshot.codeowners, maintainers),
    checkEnvironment(snapshot.environment, snapshot.branchPolicies, maintainers),
    checkSecrets(snapshot.secrets),
    checkUpdateRestriction(snapshot.rulesets, snapshot.repository, promotionAppId),
    checkPromotionKey(snapshot.promotionPolicies, snapshot.secrets, snapshot.organizationSecrets),
  ];
}
