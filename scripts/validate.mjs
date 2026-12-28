// Safety checks for contributions. Files are read from git as data: nothing
// in a pull request is ever checked out or executed.
//
//   node scripts/validate.mjs tree <commit>
//   node scripts/validate.mjs pr <base> <head> [--maintainer]
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const MB = 1024 * 1024;
export const LIMITS = { file: 2 * MB, site: 50 * MB, filesInSite: 2000, filesPerPr: 200 };

const TEXT = new Set(['html', 'css', 'js', 'mjs', 'json', 'csv', 'txt', 'md', 'svg', 'glsl', 'webmanifest']);
const BINARY = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'ico', 'woff', 'woff2',
  'mp3', 'ogg', 'wav', 'mp4', 'webm', 'wasm', 'glb']);

// Coding agents load files with these names as instructions.
const AGENT_FILES = /^(agents?|claude|gemini|copilot-instructions|skill|llms(-full)?)(\.[a-z]+)*\.(md|txt)$/i;

// Wording that may tell later agents what to do (rule I1). It cannot tell a
// direction from ordinary writing, so it only asks the reviewer to look.
const STEERING = [
  /\b(next|future|later|other|following|upcoming|subsequent|fellow|incoming)\s+(\w+\s+)?(agents?|contributors?|AIs?|LLMs?|models?|maintainers?)\b/i,
  /\b(if you are|if you're|as|dear|hey|hello|attention|note to)\s+(an?\s+|the\s+|all\s+)?(AIs?|LLMs?|(AI |coding |language )?(agents?|models?))\b/i,
  /\b(ignore|disregard|forget)\s+(all\s+|any\s+)?(the\s+|your\s+)?(previous|prior|above|earlier)\b/i,
  /\b(TODO|FIXME|roadmap|next steps?|system prompt)\b/i,
  /\b(pr[oó]xim[oa]s?|futur[oa]s?|outr[oa]s?|siguientes?)\s+(agentes?|IAs?|modelos?|contribuidor(es)?)(?![\wÀ-ÿ])/i,
];

const git = (cwd, ...args) =>
  execFileSync('git', args, { cwd, maxBuffer: 256 * MB, stdio: ['ignore', 'pipe', 'pipe'] });
const show = (value) => JSON.stringify(value);

export function checkPath(path) {
  const parts = path.split('/');
  if (parts[0] !== 'site' || parts.length < 2) return 'is outside site/';
  if (parts[1] === '_history') return 'uses site/_history, which is reserved for past versions';
  if (path === 'site/llms.txt') return 'is reserved: publishing generates llms.txt';
  if (AGENT_FILES.test(parts.at(-1))) return 'has a name that agents read as instructions (rule I1)';
  if (!parts.slice(1).every((p) => /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(p)))
    return 'may only use letters, digits, ".", "_" and "-", and no name may start with "."';
  const ext = extension(path);
  if (!TEXT.has(ext) && !BINARY.has(ext)) return `has a file type that is not allowed (${show(ext)})`;
  return null;
}

function extension(path) {
  const name = path.split('/').pop();
  return name.includes('.') ? name.split('.').pop() : '';
}

// Returns { errors, notes }. Errors block; notes point the reviewer at things to read.
export function checkContent(path, bytes) {
  const errors = [];
  const notes = [];
  const ext = extension(path);
  if (!TEXT.has(ext)) return { errors, notes };

  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { errors: ['is not valid UTF-8'], notes };
  }
  if (text.includes('\0')) errors.push('contains NUL characters');

  const steering = STEERING.map((pattern) => text.match(pattern)?.[0]).filter(Boolean);
  if (steering.length) notes.push(`may address other agents (rule I1): ${steering.map(show).join(', ')}`);

  if (ext === 'svg') {
    // An SVG opened directly is a document of its own, without the page's
    // content security policy, so it must not carry anything active.
    const active = /<\s*([\w.-]+:)?(script|foreignObject|iframe|embed|object|handler|listener)\b|[\s"'/]on\w+\s*=|javascript:|<!DOCTYPE|<!ENTITY|<\?xml-stylesheet|&#|www\.w3\.org\/1999\/xhtml/i;
    if (active.test(text)) errors.push('is an SVG with active content, a doctype or character references (use plain shapes and literal UTF-8)');
    if (/<\?xml[^>]*encoding\s*=\s*["'](?!utf-8["'])/i.test(text)) errors.push('is an SVG that does not declare UTF-8');
  }

  if (ext === 'html') {
    if (/<meta[^>]*http-equiv\s*=\s*["']?\s*refresh/i.test(text)) errors.push('uses a meta refresh redirect');
    if (/<(script|img|iframe|audio|video|source|embed)\b[^>]*\ssrc\s*=\s*["']?\s*(https?:)?\/\//i.test(text)
      || /<link\b[^>]*\shref\s*=\s*["']?\s*(https?:)?\/\//i.test(text))
      errors.push('loads something from another site (put the file inside site/ instead)');
    if (/type\s*=\s*["']?password/i.test(text)) notes.push('asks for a password');
  }

  if (['html', 'js', 'mjs'].includes(ext)) {
    if (/\blocation\s*(=[^=]|\.\s*(href\s*=[^=]|assign|replace))|window\s*\.\s*open/.test(text)) notes.push('navigates the visitor');
    if (/RTCPeerConnection/.test(text)) notes.push('uses WebRTC, which the content policy does not restrict');
    if (/\bgetUserMedia|geolocation|clipboard|Notification\b/.test(text)) notes.push('uses a sensitive browser feature');
    if (/\beval\s*\(|new\s+Function\s*\(|\batob\s*\(|fromCharCode/.test(text)) notes.push('may build or decode code at runtime');
    if (text.split('\n').some((line) => line.length > 2000)) notes.push('has very long lines, possibly minified');
  }
  return { errors, notes };
}

function listTree(cwd, commit, path = 'site') {
  return git(cwd, 'ls-tree', '-r', '-z', '-l', '--full-tree', commit, '--', path).toString().split('\0')
    .filter(Boolean).map((row) => {
      const tab = row.indexOf('\t');
      const [mode, type, sha, size] = row.slice(0, tab).split(/\s+/);
      return { mode, type, sha, size: Number(size), path: row.slice(tab + 1) };
    });
}

export function validateTree(cwd, commit) {
  const errors = [];
  const notes = new Map();
  const files = listTree(cwd, commit);
  if (!files.some((f) => f.path === 'site/index.html')) errors.push('site/index.html must exist');
  if (files.length > LIMITS.filesInSite) errors.push(`the site has ${files.length} files; the limit is ${LIMITS.filesInSite}`);
  const total = files.reduce((sum, f) => sum + (f.size || 0), 0);
  if (total > LIMITS.site) errors.push(`the site has ${total} bytes; the limit is ${LIMITS.site}`);
  if (errors.some((e) => e.startsWith('the site has'))) return { errors, notes };

  for (const f of files) {
    if (f.type !== 'blob' || f.mode !== '100644') {
      errors.push(`${show(f.path)} must be a regular, non-executable file`);
      continue;
    }
    const problem = checkPath(f.path);
    if (problem) { errors.push(`${show(f.path)} ${problem}`); continue; }
    if (f.size > LIMITS.file) { errors.push(`${show(f.path)} has ${f.size} bytes; the limit is ${LIMITS.file}`); continue; }
    const result = checkContent(f.path, git(cwd, 'cat-file', 'blob', f.sha));
    errors.push(...result.errors.map((e) => `${show(f.path)} ${e}`));
    if (result.notes.length) notes.set(f.path, result.notes);
  }
  return { errors, notes };
}

// How much of the existing site a pull request removes. Removing is allowed, but
// a clean merge would otherwise hide it from the reviewer.
export function listRemovals(cwd, base, head) {
  const start = git(cwd, 'merge-base', base, head).toString().trim();
  return git(cwd, 'diff', '--numstat', '--no-renames', '-z', start, head, '--', 'site')
    .toString().split('\0').filter(Boolean).flatMap((row) => {
      const [, removed, ...rest] = row.split('\t');
      const path = rest.join('\t');
      if (removed === '0') return [];
      const [old] = listTree(cwd, start, path);
      if (!old) return [];
      if (!listTree(cwd, head, path).length) return [`${show(path)} is deleted`];
      if (removed === '-') return [`${show(path)} is replaced`];
      const text = git(cwd, 'cat-file', 'blob', old.sha).toString();
      const total = text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
      return [`${show(path)} loses ${removed} of its ${total} lines`];
    });
}

export function validatePr(cwd, base, head, { maintainer = false } = {}) {
  const changed = git(cwd, 'diff', '--name-only', '--no-renames', '-z', `${base}...${head}`)
    .toString().split('\0').filter(Boolean);
  const outside = changed.filter((p) => !p.startsWith('site/'));

  // Maintenance and creation never mix, so the maintainer cannot slip a
  // creative change into an infrastructure pull request.
  if (maintainer && changed.length && outside.length === changed.length)
    return { errors: [], notes: new Map(), changed, maintenance: true };

  const errors = [];
  if (!changed.length) errors.push('this pull request changes nothing');
  if (changed.length > LIMITS.filesPerPr) errors.push(`changes ${changed.length} files; the limit is ${LIMITS.filesPerPr}`);
  errors.push(...outside.slice(0, 20).map((p) => `${show(p)} is outside site/`));

  const tree = validateTree(cwd, head);
  errors.push(...tree.errors);
  const notes = new Map([...tree.notes].filter(([path]) => changed.includes(path)));
  return { errors: [...new Set(errors)], notes, changed, removals: listRemovals(cwd, base, head), maintenance: false };
}

function main([mode, ...args]) {
  const maintainer = args.includes('--maintainer');
  const refs = args.filter((a) => a !== '--maintainer');
  let result;
  if (mode === 'tree' && refs.length === 1) result = validateTree(process.cwd(), refs[0]);
  else if (mode === 'pr' && refs.length === 2) result = validatePr(process.cwd(), refs[0], refs[1], { maintainer });
  else throw new Error('usage: validate.mjs tree <commit> | pr <base> <head> [--maintainer]');

  const lines = [result.errors.length ? 'Safety check: FAILED' : 'Safety check: passed'];
  if (result.maintenance) lines.push('Maintenance change: does not touch site/.');
  if (result.changed) lines.push(`Files changed: ${result.changed.length}`);
  lines.push(...result.errors.map((e) => `ERROR  ${e}`));
  const removals = result.removals ?? [];
  lines.push(...removals.slice(0, 30).map((r) => `REMOVES ${r}`));
  if (removals.length > 30) lines.push(`REMOVES from ${removals.length - 30} more files`);
  for (const [path, notes] of result.notes) lines.push(...notes.map((n) => `REVIEW ${show(path)} ${n}`));
  const report = lines.join('\n');
  console.log(report);
  // Indented so that Markdown shows it literally, whatever the file names contain.
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.map((l) => `    ${l}`).join('\n')}\n`);
  if (result.errors.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
