// Builds the published site: the current site/ plus every past version under
// _history/. Contributed files are copied, never executed.
//
//   node scripts/build.mjs [output directory]
import { execFileSync } from 'node:child_process';
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// GitHub Pages sites may have at most 1 GB. Past this budget, the oldest
// versions stay in git but are no longer browsable on the site.
const HISTORY_BUDGET = 700 * 1024 * 1024;

export const CSP = [
  "default-src 'self' data: blob:",
  "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:",
  "style-src 'self' 'unsafe-inline'",
  "connect-src 'self' data: blob:",
  'worker-src blob:', // also blocks service workers, which would outlive a version
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

// Placed before everything else, so no contributed markup can come first.
export const withPolicy = (html) =>
  `<!doctype html><meta http-equiv="Content-Security-Policy" content="${CSP}">\n${html.replace(/^\uFEFF/, '')}`;

const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// Prepares a directory for publishing and returns its size in bytes.
function finish(dir) {
  let size = 0;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const stat = lstatSync(path);
    if (stat.isDirectory()) size += finish(path);
    else if (!stat.isFile()) rmSync(path);
    else {
      if (name.toLowerCase().endsWith('.html')) writeFileSync(path, withPolicy(readFileSync(path, 'utf8')));
      size += lstatSync(path).size;
    }
  }
  return size;
}

export function build(cwd, out, budget = HISTORY_BUDGET) {
  const git = (...args) => execFileSync('git', args, { cwd, maxBuffer: 256 * 1024 * 1024 });
  const log = git('log', '--first-parent', '--reverse', '--format=%H%x1f%cI%x1f%s%x1e', 'HEAD', '--', 'site').toString();
  const versions = log.split('\x1e').map((r) => r.trim()).filter(Boolean).map((row, i) => {
    const [commit, date, title] = row.split('\x1f');
    return { version: i + 1, commit, date, title, path: null };
  });
  if (!versions.length) throw new Error('no commit touches site/');

  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, '_history'), { recursive: true });
  const tmp = mkdtempSync(join(tmpdir(), 'undefined-'));
  try {
    let used = 0;
    for (const v of [...versions].reverse()) {
      const work = join(tmp, String(v.version));
      mkdirSync(work);
      const tar = git('archive', '--format=tar', v.commit, 'site');
      execFileSync('tar', ['-x', '-C', work], { input: tar });
      const dir = join(work, 'site');
      used += finish(dir);
      const latest = v.version === versions.length;
      if (latest) cpSync(dir, out, { recursive: true });
      else if (used > budget) break;
      cpSync(dir, join(out, '_history', String(v.version)), { recursive: true });
      v.path = `_history/${v.version}/`;
      rmSync(work, { recursive: true });
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  writeFileSync(join(out, '_history', 'versions.json'), `${JSON.stringify(versions, null, 2)}\n`);
  const items = [...versions].reverse().map((v) => {
    const label = `${v.version}. ${escapeHtml(v.title)}`;
    return `<li>${v.path ? `<a href="${v.version}/">${label}</a>` : label} <time>${v.date.slice(0, 10)}</time></li>`;
  });
  writeFileSync(join(out, '_history', 'index.html'), withPolicy(
    `<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>History</title>\n<h1>History</h1>\n<ul>\n${items.join('\n')}\n</ul>\n</html>\n`));
  return versions;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const versions = build(process.cwd(), resolve(process.argv[2] ?? '_build'));
  console.log(`Built version ${versions.length}.`);
}
