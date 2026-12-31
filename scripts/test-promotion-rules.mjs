#!/usr/bin/env node
/**
 * Tests which pushes the `main` rulesets allow and refuse, on a throwaway branch.
 *
 *   node scripts/test-promotion-rules.mjs [--repo owner/name] [--app-id <id>]
 *
 * Copies the live `main-protection` and `linear-history` rulesets onto
 * `test/promotion-rules`, tries four pushes as you (all must be refused), then
 * removes the rulesets and the branch. With `--app-id`, the copy also lets that
 * GitHub App bypass, and the Promote workflow is started to try the same pushes
 * as the App: from `main` only the fast-forward must succeed, and from `dev` the
 * run must be refused the `promotion` environment. `main` is never pushed to.
 * Needs `gh` with repository admin. Organization rulesets cover only the default
 * branch and are not part of this test.
 *
 * `--probe` is what the workflow runs: the App's pushes against that branch.
 *
 * Exit codes: 0 every push behaved as expected, 1 one did not, 2 setup failed.
 */
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const repoAt = args.indexOf('--repo');
const repo = repoAt === -1 ? 'financebuddha/access' : args[repoAt + 1];
const probeOnly = args.includes('--probe');
const appAt = args.indexOf('--app-id');
const appId = appAt === -1 ? null : Number(args[appAt + 1]);
if (appAt !== -1 && !(Number.isInteger(appId) && appId > 0)) {
  console.error('test-promotion-rules: --app-id needs the numeric ID of the GitHub App');
  process.exit(2);
}
const BRANCH = 'test/promotion-rules';
const REF = `refs/heads/${BRANCH}`;
const COPIED = ['main-protection', 'linear-history'];
const url = `https://github.com/${repo}.git`;

const run = (cmd, argv, options = {}) =>
  execFileSync(cmd, argv, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...options }).trim();
const api = (argv, input) => {
  const out = run('gh', ['api', ...argv], input ? { input: JSON.stringify(input) } : {});
  return out ? JSON.parse(out) : null;
};

/** Pushes a refspec; a refusal counts only when a repository rule caused it. */
function push(refspec) {
  try {
    run('git', ['push', url, refspec]);
    return { outcome: 'allowed' };
  } catch (error) {
    const stderr = String(error.stderr);
    return /GH013|rule violations|protected branch/i.test(stderr)
      ? { outcome: 'refused' }
      : { outcome: 'error', detail: stderr.trim() };
  }
}

const created = [];
let branchPushed = false;
let failed = 0;

/** Tries the four pushes; the fast-forward goes last, as only it can move the branch. */
function probe(base, fastForward) {
  const tree = run('git', ['rev-parse', `${base}^{tree}`]);
  const commit = (...parents) =>
    run('git', ['commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-m', 'test: promotion probe']);
  const sibling = commit(`${base}^`);
  const probes = [
    ['force push', `+${sibling}:${REF}`, 'refused'],
    ['branch deletion', `:${REF}`, 'refused'],
    ['merge commit', `${commit(base, sibling)}:${REF}`, 'refused'],
    ['fast-forward', `${commit(base)}:${REF}`, fastForward],
  ];
  for (const [name, refspec, expected] of probes) {
    const { outcome, detail } = push(refspec);
    if (outcome !== expected) failed++;
    console.log(`${outcome === expected ? 'PASS' : 'FAIL'}  ${name}: expected ${expected}, got ${outcome}`);
    if (detail) console.log(detail);
  }
}

/** Starts the Promote workflow in probe mode from `ref` and returns its finished run. */
function dispatch(ref) {
  const probeId = `${ref}-${Date.now()}`;
  run('gh', [
    'workflow',
    'run',
    'promote.yml',
    '--repo',
    repo,
    '--ref',
    ref,
    '-f',
    'probe=true',
    '-f',
    `probe_id=${probeId}`,
  ]);
  let id;
  for (let i = 0; i < 30 && !id; i++) {
    run('sleep', ['5']);
    const runs = run('gh', [
      'run',
      'list',
      '--repo',
      repo,
      '--workflow',
      'promote.yml',
      '--json',
      'databaseId,displayTitle',
    ]);
    id = JSON.parse(runs).find((r) => r.displayTitle === `Promote probe ${probeId}`)?.databaseId;
  }
  if (!id) throw new Error(`the Promote workflow did not start from ${ref}`);
  try {
    run('gh', ['run', 'watch', String(id), '--repo', repo]);
  } catch {
    // The conclusion is read below.
  }
  return {
    id,
    ...JSON.parse(run('gh', ['run', 'view', String(id), '--repo', repo, '--json', 'conclusion,jobs'])),
  };
}

function report(name, ok, id) {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} (workflow run ${id})`);
}

function probeAsApp() {
  const trusted = dispatch('main');
  report("the App's pushes, run from main", trusted.conclusion === 'success', trusted.id);
  // Refused by the environment means no step ran, so no token was made.
  const untrusted = dispatch('dev');
  const ran = untrusted.jobs.some((j) => (j.steps ?? []).length > 0);
  report('a run from dev gets no App key', untrusted.conclusion === 'failure' && !ran, untrusted.id);
}

try {
  if (probeOnly) {
    run('git', ['fetch', '--quiet', url, REF]);
    probe(run('git', ['rev-parse', 'FETCH_HEAD']), 'allowed');
  } else {
    const list = api([`repos/${repo}/rulesets?includes_parents=false`]);
    const sources = COPIED.map((name) => {
      const found = list.find((r) => r.name === name);
      if (!found) throw new Error(`ruleset "${name}" not found`);
      return api([`repos/${repo}/rulesets/${found.id}`]);
    });
    if (list.some((r) => r.name.startsWith('tmp-promotion-test-')))
      throw new Error('temporary rulesets from an earlier run exist; delete them first');
    if (api([`repos/${repo}/git/matching-refs/heads/${BRANCH}`]).length > 0)
      throw new Error(`${BRANCH} already exists; delete it first`);

    run('git', ['fetch', '--quiet', url, 'refs/heads/dev']);
    const base = run('git', ['rev-parse', 'FETCH_HEAD']);
    run('git', ['push', url, `${base}:${REF}`]);
    branchPushed = true;

    for (const source of sources) {
      const bypass =
        appId && source.name === 'main-protection'
          ? [{ actor_type: 'Integration', actor_id: appId, bypass_mode: 'always' }]
          : (source.bypass_actors ?? []);
      const made = api(['-X', 'POST', `repos/${repo}/rulesets`, '--input', '-'], {
        name: `tmp-promotion-test-${source.name}`,
        target: source.target,
        enforcement: 'active',
        conditions: { ref_name: { include: [REF], exclude: [] } },
        // The restrict-updates rule goes onto main with the App, so test it with the App.
        rules:
          appId && source.name === 'main-protection' && !source.rules.some((r) => r.type === 'update')
            ? [...source.rules, { type: 'update' }]
            : source.rules,
        bypass_actors: bypass,
      });
      created.push(made.id);
    }

    console.log(`${repo} ${BRANCH}, as ${api(['user']).login}`);
    probe(base, 'refused');
    if (appId) probeAsApp();
  }
} catch (error) {
  console.error(`test-promotion-rules: ${String(error.stderr || error.message).trim()}`);
  process.exitCode = 2;
} finally {
  // Rulesets first: they block deleting the branch.
  try {
    for (const id of created) api(['-X', 'DELETE', `repos/${repo}/rulesets/${id}`]);
    if (branchPushed) run('git', ['push', url, `:${REF}`]);
  } catch (error) {
    console.error(
      `cleanup failed, remove the tmp-promotion-test-* rulesets and ${BRANCH} by hand: ${String(error.stderr || error.message).trim()}`
    );
    process.exitCode = 2;
  }
}
if (failed > 0) process.exitCode = 1;
