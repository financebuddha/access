#!/usr/bin/env node
/**
 * Promotes an approved `dev` -> `main` pull request
 * by fast-forwarding the base branch, so no merge commit is made and no commit
 * is rewritten. GitHub then marks the pull request merged.
 *
 * Usage:
 *   node scripts/promote.mjs <pr-number> [--repo owner/name] [--push]
 *
 * Without --push it only reports. --push is for the Promote workflow: the GitHub
 * App it runs as is the only actor the `main` pull request ruleset lets through.
 * The push is never forced, and it starts Publish, which needs its own approval.
 *
 * Exit codes: 0 ready or pushed, 1 refused or failed, 2 usage error.
 */
import { execFileSync } from 'node:child_process';

import { promotionProblems } from './promote-lib.mjs';

const MAINTAINERS = ['aniket-zap', 'sudhanshu-zap'];
const USAGE = 'usage: promote.mjs <pr-number> [--repo owner/name] [--push]';

const args = process.argv.slice(2);
const push = args.includes('--push');
const at = args.indexOf('--repo');
const repo = at === -1 ? 'financebuddha/access' : args[at + 1];
const rest = args.filter((a, i) => a !== '--push' && (at === -1 || (i !== at && i !== at + 1)));
const number = Number(rest[0]);
if (rest.length !== 1 || !Number.isInteger(number) || number < 1 || !repo?.includes('/')) {
  console.error(USAGE);
  process.exit(2);
}

const run = (command, argv) => execFileSync(command, argv, { encoding: 'utf8' });
const json = (argv) => JSON.parse(run('gh', argv));

const fields = 'state,isDraft,baseRefName,headRefName,headRefOid,isCrossRepository,reviews,author';
const [owner, name] = repo.split('/');
const query = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){
  pullRequest(number:$number){reviewThreads(first:100){nodes{isResolved} pageInfo{hasNextPage}}}}}`;
// In the workflow the token is the App's, so the person is passed in.
const actor = process.env.PROMOTION_ACTOR || json(['api', 'user']).login;

/** Reads the pull request as it is now and stops unless every check passes. */
function evaluate() {
  const pr = json(['pr', 'view', String(number), '--repo', repo, '--json', fields]);
  const threads = json([
    'api',
    'graphql',
    '-f',
    `query=${query}`,
    '-f',
    `owner=${owner}`,
    '-f',
    `name=${name}`,
    '-F',
    `number=${number}`,
  ]).data.repository.pullRequest.reviewThreads;
  const [last] = json(['api', `repos/${repo}/activity?ref=refs/heads/${pr.headRefName}&per_page=1`]);
  const checkRuns = json([
    'api',
    '--paginate',
    '--slurp',
    `repos/${repo}/commits/${pr.headRefOid}/check-runs?per_page=100`,
  ]).flatMap((page) => page.check_runs);
  const requiredChecks = json(['api', `repos/${repo}/rules/branches/${pr.baseRefName}`])
    .filter((r) => r.type === 'required_status_checks')
    .flatMap((r) => r.parameters.required_status_checks);
  const problems = promotionProblems({
    pr,
    actor,
    requiredChecks,
    checkRuns,
    compare: json(['api', `repos/${repo}/compare/${pr.baseRefName}...${pr.headRefOid}`]),
    // More than one page cannot be verified here, so it counts as unresolved.
    unresolvedThreads:
      threads.nodes.filter((t) => !t.isResolved).length + (threads.pageInfo.hasNextPage ? 1 : 0),
    headMessage: json(['api', `repos/${repo}/commits/${pr.headRefOid}`]).commit.message,
    lastPush: { after: last?.after, actor: last?.actor?.login },
    maintainers: MAINTAINERS,
  });
  if (problems.length > 0) {
    for (const p of problems) console.log(`promote: REFUSED ${p}`);
    process.exit(1);
  }
  return pr;
}

const pr = evaluate();
const target = `refs/heads/${pr.baseRefName}`;
if (!push) {
  console.log(`promote: ready. --push would fast-forward ${target} to ${pr.headRefOid}.`);
  process.exit(0);
}
const url = `https://github.com/${repo}.git`;
run('git', ['fetch', '--quiet', url, pr.headRefName]);
// Check again right before moving the branch: a review or check may have changed.
if (evaluate().headRefOid !== pr.headRefOid) {
  console.log('promote: REFUSED the head changed while promoting');
  process.exit(1);
}
run('git', ['push', url, `${pr.headRefOid}:${target}`]);
console.log(`promote: ${target} is now ${pr.headRefOid}.`);
