// Publishes the app to Cloudflare Pages (https://rpg-player.pages.dev):
//   npm run deploy
// The first time on a computer, sign in to Cloudflare with: npx wrangler login
//
// It publishes only what is committed and pushed to GitHub, so the public site
// always matches the public source code (the GNU GPL asks for that). It runs
// the checks and tests, builds the app, then uploads dist/ with Cloudflare's wrangler tool.
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';

const PROJECT = 'rpg-player';
const BRANCH = 'main';
const root = path.resolve(import.meta.dirname, '..');

function git(...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

function run(file, args) {
  const r = spawnSync(file, args, { cwd: root, stdio: 'inherit' });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

function stop(message) {
  console.error(`\nNot published: ${message}\n`);
  process.exit(1);
}

const npmCli = process.env.npm_execpath;
if (!npmCli) stop('run this with "npm run deploy".');

const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
if (branch !== BRANCH) stop(`you are on the "${branch}" branch. Switch to "${BRANCH}" first.`);
const changes = git('status', '--porcelain');
if (changes) stop(`some changes are not committed yet:\n${changes}`);
const head = git('rev-parse', 'HEAD');
const pushed = spawnSync('git', ['merge-base', '--is-ancestor', 'HEAD', `origin/${BRANCH}`], { cwd: root }).status === 0;
if (!pushed) stop(`commit ${head.slice(0, 7)} is not on GitHub yet. Push it first (git push).`);

// Nothing goes out that doesn't pass the checks ("npm run deploy -- --skip-checks" leaves them out).
if (!process.argv.includes('--skip-checks')) {
  run(process.execPath, [npmCli, 'run', 'typecheck']);
  run(process.execPath, [npmCli, 'test']);
}
run(process.execPath, [npmCli, 'run', 'build']);
run(process.execPath, [
  path.join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js'),
  'pages',
  'deploy',
  'dist',
  `--project-name=${PROJECT}`,
  `--branch=${BRANCH}`,
  `--commit-hash=${head}`,
  `--commit-message=${git('log', '-1', '--format=%s')}`,
]);
