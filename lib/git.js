'use strict';
// Git operations for GitNest. Plain child_process git, no dependencies,
// so the same module works in Electron's main process and in plain node (tests).

const { execFile, spawn } = require('child_process');
const fsp = require('fs/promises');
const path = require('path');

const SKIP_DIRS = new Set([
  'node_modules', 'build', 'dist', 'out', 'target', 'bin', 'obj',
  '.venv', 'venv', '__pycache__', '.gradle', '.idea', '.cache', 'DerivedData',
]);

// When GitNest is launched from Finder it inherits the minimal Finder PATH
// (/usr/bin:/bin:/usr/sbin:/sbin), so git helpers installed by Homebrew are
// invisible to git: filters like "git-lfs filter-process" (used by .gitattributes)
// fail with "git-lfs: command not found". Prepend the common prefix locations.
function gitEnv() {
  const cur = process.env.PATH || '';
  const have = new Set(cur.split(':'));
  const extra = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/local/sbin'].filter((d) => !have.has(d));
  return { ...process.env, PATH: [...extra, cur].filter(Boolean).join(':') };
}

// Run a git command, never throws: resolves { ok, code, stdout, stderr }
function run(cwd, args, timeout = 30000) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, maxBuffer: 64 * 1024 * 1024, timeout, windowsHide: true, env: gitEnv() },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: stdout || '',
          stderr: stderr || '',
        });
      });
  });
}

// Retry a git call while another process holds .git/index.lock. Xcode and
// other tools poll the working tree with git status, which refreshes the
// index and takes the same lock GitNest's mutating calls need; a collision
// fails with "index.lock: File exists". Git calls fail atomically when the
// lock is busy, so retrying the whole call is safe. Gives up after ~4s.
async function runWithLockRetry(cwd, args, timeout = 30000) {
  let r = await run(cwd, args, timeout);
  for (let i = 0; i < 20 && !r.ok && /index\.lock/.test(r.stderr); i++) {
    await new Promise((res) => setTimeout(res, 200));
    r = await run(cwd, args, timeout);
  }
  return r;
}

// ---- operation log -------------------------------------------------------
// Only commands that modify the repository are logged (stage, commit, push,
// branch operations, ...). Informative calls (status, log, diff) are not.
const opLog = [];
const opListeners = [];

function onOp(cb) { opListeners.push(cb); }

function getOpLog() { return opLog.slice(); }

function logOp(cwd, args, r) {
  // Staging via the selection spams the log with git add / git reset (and the
  // no-commits fallback git rm --cached); leave those quiet calls out.
  if (args[0] === 'add' || args[0] === 'reset' || (args[0] === 'rm' && args.includes('--cached'))) return;
  const entry = {
    time: new Date().toISOString(),
    repo: path.basename(cwd) || cwd,
    command: ['git', ...args].join(' '),
    ok: r.ok,
    response: (r.stderr || r.stdout || '').trim(),
  };
  opLog.unshift(entry);
  if (opLog.length > 300) opLog.length = 300;
  for (const cb of opListeners) {
    try { cb(entry); } catch { /* listener errors never break the op */ }
  }
}

// Run a git command that modifies the repository, and log it.
async function mutating(cwd, args, timeout) {
  const r = await runWithLockRetry(cwd, args, timeout);
  logOp(cwd, args, r);
  return r;
}

// Clone a repository URL into parentDir/<name>. Logged as a mutating call:
// it creates a new repository on disk. name defaults to the repo name from
// the URL. onProgress receives { stage, pct, text } as git reports it.
async function cloneRepo(url, parentDir, name, onProgress) {
  name = (name || '').trim().replace(/[\\/]+/g, '-') ||
    path.basename(url.replace(/\/+$/, '').replace(/\.git$/, '')) || 'repo';
  const target = path.join(parentDir, name);
  // git runs with parentDir as its working directory, so it must exist
  try { await fsp.access(parentDir); } catch { return { ok: false, error: `Directory does not exist: ${parentDir}` }; }
  const args = ['clone', '--progress', url, target];
  // cloning can take a while on large repositories: stream git's progress
  // output (on stderr) instead of waiting for the process to exit
  const r = await new Promise((resolve) => {
    const child = spawn('git', args, { cwd: parentDir });
    let stdout = '';
    let stderr = '';
    let carry = ''; // partial progress line carried over to the next chunk
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => {
      stderr += d;
      if (!onProgress) return;
      // progress output is \r- or \n-separated; at high transfer rates the
      // meter lines arrive buried inside large pipe chunks, so scan every
      // complete segment and carry the trailing partial line over
      carry += d.toString();
      const parts = carry.split(/[\r\n]+/);
      carry = parts.pop() || '';
      for (const raw of parts) {
        const line = raw.trim();
        const m = line.match(/(Counting objects|Compressing objects|Receiving objects|Resolving deltas|Updating files):.*?(\d+)%/);
        if (m) onProgress({ stage: m[1], pct: parseInt(m[2], 10), text: line });
      }
    });
    child.on('error', (err) => resolve({ ok: false, error: String(err.message), stdout, stderr }));
    child.on('close', (code) => resolve({ ok: code === 0, error: code === 0 ? '' : (stderr || stdout || '').trim(), stdout, stderr }));
  });
  logOp(parentDir, args, r);
  return r.ok ? { ok: true, path: target } : { ok: false, error: (r.stderr || r.stdout || '').trim() };
}

async function isRepo(dir) {
  try {
    const st = await fsp.lstat(path.join(dir, '.git'));
    return true; // .git may be a directory or a file (submodules, worktrees)
  } catch {
    return false;
  }
}

// Walk rootPath and return every directory containing a .git entry.
// A repo nested inside another repo is found too: detection happens per
// directory, and we keep descending so nap/modules/... style trees come out whole.
async function findRepos(rootPath, maxDepth = 5) {
  const found = [];
  async function walk(dir, depth) {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((e) => e.name === '.git')) found.push(dir);
    if (depth >= maxDepth) return;
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (e.name === '.git' || e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
      await walk(path.join(dir, e.name), depth + 1);
    }
  }
  await walk(rootPath, 0);
  return found.sort();
}

function parseStatus(text) {
  const result = { branch: null, upstream: null, ahead: 0, behind: 0, entries: [] };
  for (const line of text.split('\n')) {
    if (line.startsWith('## ')) {
      const m = line.slice(3);
      const branchPart = m.split(' [')[0];
      const [local, remote] = branchPart.split('...');
      result.branch = local.trim();
      result.upstream = remote ? remote.trim() : null;
      const ab = m.match(/ahead (\d+)/);
      if (ab) result.ahead = parseInt(ab[1], 10);
      const bb = m.match(/behind (\d+)/);
      if (bb) result.behind = parseInt(bb[1], 10);
    } else if (line.length >= 3 && line !== '#') {
      const x = line[0];
      const y = line[1];
      let file = line.slice(3);
      let orig = null;
      const arrow = file.indexOf(' -> ');
      if (arrow !== -1) {
        orig = file.slice(0, arrow);
        file = file.slice(arrow + 4);
      }
      result.entries.push({ x, y, file, orig });
    }
  }
  return result;
}

// Porcelain xy pairs that mean the path has an unresolved merge conflict.
const CONFLICT_PAIRS = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

// True while a merge is in progress (MERGE_HEAD exists): a commit is then
// meaningful even with an empty index, because it completes the merge.
async function mergeInProgress(repoPath) {
  // Cheap path first: .git is a directory in the normal case, so a single
  // stat settles it without spawning git. This runs for every repo on every
  // status refresh, so keeping it process-free matters.
  try {
    await fsp.stat(path.join(repoPath, '.git', 'MERGE_HEAD'));
    return true;
  } catch (e) {
    // ENOENT: no MERGE_HEAD (the common case). ENOTDIR: .git is a file
    // (worktree/submodule), so ask git where the real git dir lives.
    if (e.code !== 'ENOTDIR') return false;
  }
  const g = await run(repoPath, ['rev-parse', '--git-path', 'MERGE_HEAD']);
  if (!g.ok || !g.stdout.trim()) return false;
  try {
    await fsp.access(path.resolve(repoPath, g.stdout.trim()));
    return true;
  } catch {
    return false;
  }
}

// Bounded-map write: re-inserting the key moves it to the most-recently-used
// end, and overflow evicts the oldest entry. Every long-lived cache below is
// written through this so a session with many repos cannot grow them without
// limit.
const CACHE_MAX = 50;
function cacheSet(map, key, value) {
  map.delete(key);
  map.set(key, value);
  while (map.size > CACHE_MAX) map.delete(map.keys().next().value);
}

// Files inside a nested repository belong to that repo: it has its own entry
// in the tree and its own status, so its files never show up in the parent's
// changes lists. Cached briefly; the scan already walks the same tree.
const nestedCache = new Map(); // repoPath -> { at, rels }
const NESTED_TTL = 60000;

// Fresh tree-scan results handed over by the main process (it walks the tree
// for the repo list anyway). nestedRepoRels reuses them instead of walking
// every repo's tree again on cache expiry.
const scanCache = new Map(); // rootPath -> { at, repos }
const SCAN_TTL = 60000;

function rememberScan(rootPath, repos) {
  cacheSet(scanCache, path.resolve(rootPath), {
    at: Date.now(),
    repos: repos.map((p) => path.resolve(p)),
  });
}

async function nestedRepoRels(repoPath) {
  const key = path.resolve(repoPath);
  const hit = nestedCache.get(key);
  if (hit && Date.now() - hit.at < NESTED_TTL) return hit.rels;
  // A fresh scan covers this repo: derive the nested repos from it, no walk.
  for (const [root, s] of scanCache) {
    if (Date.now() - s.at >= SCAN_TTL) continue;
    if (!(key === root || key.startsWith(root + path.sep))) continue;
    const rels = s.repos
      .filter((p) => p !== key && p.startsWith(key + path.sep))
      .map((p) => path.relative(key, p));
    cacheSet(nestedCache, key, { at: Date.now(), rels });
    return rels;
  }
  const found = await findRepos(repoPath);
  const rels = found
    .map((p) => path.resolve(p))
    .filter((p) => p !== key)
    .map((p) => path.relative(key, p));
  cacheSet(nestedCache, key, { at: Date.now(), rels });
  return rels;
}

function inNestedRepo(file, rels) {
  return rels.some((nr) => file === nr || file.startsWith(nr + '/'));
}

async function status(repoPath) {
  // --untracked-files=all lists every file inside an untracked directory
  // instead of collapsing the directory to one "dir/" entry, so all changed
  // files in all recursive subdirectories always show individually
  const r = await run(repoPath, ['status', '--porcelain=v1', '-b', '--untracked-files=all']);
  if (!r.ok) return { error: r.stderr.trim(), branch: null, staged: [], unstaged: [], untracked: [], conflicts: [], dirty: 0 };
  const s = parseStatus(r.stdout);
  const nested = await nestedRepoRels(repoPath);
  s.staged = [];
  s.unstaged = [];
  s.untracked = [];
  s.conflicts = [];
  let dirty = 0;
  for (const e of s.entries) {
    // skip files that live inside a nested repo (and rename sources there)
    if (inNestedRepo(e.file, nested) || (e.orig && inNestedRepo(e.orig, nested))) continue;
    dirty++;
    if (e.x === '?' && e.y === '?') {
      s.untracked.push({ file: e.file, status: 'untracked' });
    } else if (CONFLICT_PAIRS.has(e.x + e.y)) {
      s.conflicts.push({ file: e.file, status: e.x + e.y });
    } else {
      if (e.x !== ' ' && e.x !== '?') s.staged.push({ file: e.file, orig: e.orig, status: e.x });
      if (e.y !== ' ' && e.y !== '?') s.unstaged.push({ file: e.file, status: e.y });
    }
  }
  s.dirty = dirty;
  s.merging = await mergeInProgress(repoPath);
  return s;
}

async function stage(repoPath, filesToStage) {
  if (!filesToStage.length) return { ok: true };
  const r = await mutating(repoPath, ['add', '--', ...filesToStage]);
  return { ok: r.ok, error: r.stderr.trim() };
}

async function unstage(repoPath, filesToUnstage) {
  if (!filesToUnstage.length) return { ok: true };
  let r = await mutating(repoPath, ['reset', '-q', 'HEAD', '--', ...filesToUnstage]);
  if (!r.ok) {
    // Repository without any commits yet: fall back to removing from the index.
    r = await mutating(repoPath, ['rm', '--cached', '-r', '-q', '--ignore-unmatch', '--', ...filesToUnstage]);
  }
  return { ok: r.ok, error: r.stderr.trim() };
}

async function commit(repoPath, message, opts = {}) {
  const msg = (message || '').trim();
  if (!msg) return { ok: false, error: 'Empty commit message.' };
  // A file can be modified again after being staged; the index then still
  // holds the older snapshot. Re-add everything already in the index so the
  // commit picks up the latest content (quiet: selection staging is not logged).
  const idx = await run(repoPath, ['diff', '--cached', '--name-only', '--no-renames']);
  if (idx.ok && idx.stdout.trim()) {
    const paths = idx.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
    await mutating(repoPath, ['add', '--', ...paths]);
  }
  // While a merge is in progress the merged changes live in the index. If the
  // index matches HEAD anyway, the merge content was unstaged or reverted and
  // this commit would record the merge without any of it. Require a confirm.
  if (!opts.allowEmptyMerge) {
    const merging = await mergeInProgress(repoPath);
    if (merging && !(idx.ok && idx.stdout.trim())) {
      return { ok: false, emptyMerge: true, error: 'A merge is in progress, but the index matches HEAD: this commit would record the merge without any of the merged changes. Commit anyway?' };
    }
  }
  const r = await mutating(repoPath, ['commit', '-m', msg]);
  return { ok: r.ok, error: r.stderr.trim() };
}

async function push(repoPath) {
  // A new local branch has no upstream yet: push with --set-upstream so the
  // remote branch is created and tracking is set in one go. Plain push
  // otherwise. Origin is preferred, else the first configured remote.
  let remote = 'origin';
  const rm = await run(repoPath, ['remote']);
  const remotes = rm.ok ? rm.stdout.split('\n').map((s) => s.trim()).filter(Boolean) : [];
  if (!remotes.includes('origin') && remotes.length) remote = remotes[0];
  let args = ['push'];
  const cur = await run(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const branch = cur.ok ? cur.stdout.trim() : '';
  const hasUpstream = await run(repoPath, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  if (branch && branch !== 'HEAD' && !hasUpstream.ok) args = ['push', '--set-upstream', remote, branch];
  const r = await mutating(repoPath, args, 120000);
  return { ok: r.ok, error: r.stderr.trim() };
}

async function pull(repoPath) {
  const r = await mutating(repoPath, ['pull', '--no-edit'], 120000);
  return { ok: r.ok, error: r.stderr.trim() };
}

async function fetchAll(repoPath) {
  const r = await mutating(repoPath, ['fetch', '--all', '--prune'], 120000);
  return { ok: r.ok, error: r.stderr.trim() };
}

// ---- branches ------------------------------------------------------------

// All local branches; current marks the checked-out one. Branches that only
// exist on a remote are returned too, so the dropdown shows everything the
// repository knows about:
// - upstream/* (the fork convention) always, under their own group;
// - origin/* only when there is no local branch with the same name (a local
//   twin already appears once; origin/stable with no local stable is the
//   case that was missing before). Both are flagged remote:true with the
//   full remote/... name and the short name, so they can be merged, checked
//   out locally or diffed against.
async function branches(repoPath) {
  const r = await run(repoPath, ['branch', '--format=%(refname:short)%09%(HEAD)']);
  if (!r.ok) return { error: r.stderr.trim() };
  const list = r.stdout.split('\n').filter(Boolean).map((l) => {
    const [name, head] = l.split('\t');
    return { name, current: head === '*' };
  });
  const current = (list.find((b) => b.current) || {}).name || null;
  const localNames = new Set(list.map((b) => b.name));
  const rm = await run(repoPath, ['remote']);
  const remotes = rm.ok ? rm.stdout.split('\n').map((s) => s.trim()).filter(Boolean) : [];
  let upstream = [];
  let origin = [];
  if (remotes.length) {
    const rr = await run(repoPath, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes/']);
    if (rr.ok) {
      const refs = rr.stdout.split('\n').map((s) => s.trim()).filter((n) => n && !n.endsWith('/HEAD'));
      upstream = refs
        .filter((n) => n.startsWith('upstream/'))
        .map((n) => ({ name: n, short: n.slice('upstream/'.length), remote: true, current: false }));
      origin = refs
        .filter((n) => n.startsWith('origin/') && !localNames.has(n.slice('origin/'.length)))
        .map((n) => ({ name: n, short: n.slice('origin/'.length), remote: true, current: false }));
    }
  }
  return { branches: list, current, upstream, origin };
}

async function checkout(repoPath, name) {
  let args = ['checkout', name];
  // A remote branch (upstream/x for forks, origin/x otherwise) is checked out
  // as a local branch tracking it: plain "git checkout origin/x" detaches
  // HEAD, and for forks the same name always also exists on origin, so
  // "git checkout x" would pick that one instead.
  if (name.startsWith('upstream/') || name.startsWith('origin/')) {
    const short = name.slice(name.indexOf('/') + 1);
    const local = await run(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${short}`]);
    args = local.ok
      ? ['checkout', short] // a local branch with that name exists already
      : ['checkout', '-b', short, '--track', name];
  }
  const r = await mutating(repoPath, args);
  return { ok: r.ok, error: r.stderr.trim() };
}

async function createBranch(repoPath, name) {
  const r = await mutating(repoPath, ['checkout', '-b', name]);
  return { ok: r.ok, error: r.stderr.trim() };
}

// Local only: never touches a remote.
async function deleteBranch(repoPath, name) {
  const r = await mutating(repoPath, ['branch', '-D', name]);
  return { ok: r.ok, error: r.stderr.trim() };
}

async function merge(repoPath, name) {
  const r = await mutating(repoPath, ['merge', name], 120000);
  const conflicted = !r.ok && /conflict/i.test(r.stdout + r.stderr);
  return { ok: r.ok, error: r.stderr.trim(), output: (r.stdout || '').trim(), conflicted };
}

// Branch names for the conflict-resolve menu: the checked-out branch (ours)
// and the branch being merged in (theirs), when it can be named.
async function mergeBranchNames(repoPath) {
  const ours = await run(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
  let theirs = 'theirs';
  const head = await run(repoPath, ['rev-parse', 'MERGE_HEAD']);
  if (head.ok && head.stdout.trim()) {
    const n = await run(repoPath, ['name-rev', '--name-only', '--exclude=tags/*', head.stdout.trim()]);
    if (n.ok && n.stdout.trim()) theirs = n.stdout.trim().replace(/^remotes\//, '');
  }
  return { ours: ours.ok && ours.stdout.trim() ? ours.stdout.trim() : 'ours', theirs };
}

// Resolve a conflicted file by taking one side's contents. For content
// conflicts that is checkout --ours/--theirs followed by staging; when one
// side deleted the file, taking that side means removing it and taking the
// other means keeping the surviving version.
async function resolveConflict(repoPath, file, side) {
  const st = await status(repoPath);
  const c = (st.conflicts || []).find((x) => x.file === file);
  const pair = c ? c.status : 'UU';
  let r;
  if (pair === 'UU' || pair === 'AA') {
    r = await mutating(repoPath, ['checkout', side === 'ours' ? '--ours' : '--theirs', '--', file]);
    if (!r.ok) return { ok: false, error: r.stderr.trim() };
    r = await mutating(repoPath, ['add', '--', file]);
  } else if ((pair === 'UD' && side === 'ours') || (pair === 'DU' && side === 'theirs')) {
    r = await mutating(repoPath, ['rm', '-q', '-f', '--', file]);
  } else {
    r = await mutating(repoPath, ['add', '--', file]);
  }
  return { ok: r.ok, error: r.stderr.trim() };
}

function parseLogOutput(stdout) {
  return stdout
    .split('\x1e')
    .map((chunk) => chunk.trim())
    .filter(Boolean)
    .map((chunk) => {
      const [hash, author, date, subject, body, refs] = chunk.split('\x1f');
      const tags = (refs || '')
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.startsWith('tag: '))
        .map((s) => s.slice(5));
      return { hash, author, date, subject, body: (body || '').trim(), tags };
    });
}

// maxCount 0 (the default) means uncapped: every commit is returned. When a
// cap is set, one extra entry is fetched so the caller can tell the list was
// cut off, and rev-list gives the real total for a "showing x of y" note.
//
// Uncapped results are cached against the repo's HEAD hash and its refs: the
// history of a repo only changes when HEAD or a ref moves (new commits,
// amend, rebase, new or moved tags), so with both unchanged the previous
// parse is served straight back instead of re-running git log. This is what
// keeps the 5-second refresh cheap on repos with tens of thousands of commits.
const logCache = new Map(); // "repo|paths" -> { sig, result }

async function log(repoPath, maxCount = 0, paths = []) {
  const capped = maxCount > 0;
  if (!capped) {
    const key = `${path.resolve(repoPath)}|${paths.join('\u0000')}`;
    const [headR, refsR] = await Promise.all([
      run(repoPath, ['rev-parse', 'HEAD']),
      run(repoPath, ['for-each-ref', '--format=%(refname)%09%(objectname)']),
    ]);
    if (headR.ok && refsR.ok) {
      const sig = `${headR.stdout.trim()}\n${refsR.stdout}`;
      const hit = logCache.get(key);
      if (hit && hit.sig === sig) {
        cacheSet(logCache, key, hit); // refresh recency for eviction
        return hit.result;
      }
      const result = await runLog(repoPath, maxCount, paths);
      cacheSet(logCache, key, { sig, result });
      return result;
    }
  }
  return runLog(repoPath, maxCount, paths);
}

async function runLog(repoPath, maxCount = 0, paths = []) {
  const capped = maxCount > 0;
  const args = [
    'log', ...(capped ? [`--max-count=${maxCount + 1}`] : []), '--date=iso-strict',
    '--pretty=format:%h%x1f%an%x1f%ad%x1f%s%x1f%b%x1f%D%x1e',
  ];
  if (paths.length) { args.push('--'); args.push(...paths); }
  const [r, countR] = await Promise.all([
    run(repoPath, args),
    capped
      ? run(repoPath, ['rev-list', '--count', 'HEAD', ...(paths.length ? ['--', ...paths] : [])])
      : Promise.resolve({ ok: true, stdout: '' }),
  ]);
  if (!r.ok) {
    // Fresh repository without commits: not an error, just an empty history.
    if (/does not have any commits yet|bad revision/i.test(r.stderr)) {
      return { entries: [], truncated: false, total: 0 };
    }
    return { error: r.stderr.trim() };
  }
  const all = parseLogOutput(r.stdout);
  return {
    entries: capped ? all.slice(0, maxCount) : all,
    truncated: capped && all.length > maxCount,
    total: capped ? (countR.ok ? parseInt(countR.stdout.trim(), 10) : null) : all.length,
  };
}

// Commits in a range such as "main..feature": the ones the second branch has
// that the first does not, i.e. what a merge of the second branch would bring in.
// maxCount+1 entries are fetched so the caller can tell the list was cut off.
async function logRange(repoPath, range, maxCount = 0) {
  // maxCount 0 (the default) means uncapped: every commit in the range.
  const capped = maxCount > 0;
  const args = [
    'log', ...(capped ? [`--max-count=${maxCount + 1}`] : []), '--date=iso-strict',
    '--pretty=format:%h%x1f%an%x1f%ad%x1f%s%x1f%b%x1f%D%x1e',
    range,
  ];
  const [r, countR] = await Promise.all([
    run(repoPath, args),
    capped ? run(repoPath, ['rev-list', '--count', range]) : Promise.resolve({ ok: true, stdout: '' }),
  ]);
  if (!r.ok) return { error: r.stderr.trim() };
  const all = parseLogOutput(r.stdout);
  return {
    entries: capped ? all.slice(0, maxCount) : all,
    truncated: capped && all.length > maxCount,
    total: capped ? (countR.ok ? parseInt(countR.stdout.trim(), 10) : null) : all.length,
  };
}

async function show(repoPath, hash) {
  const msg = await run(repoPath, ['log', '-1', '--pretty=format:%H%n%an%n%ad%n%B', hash]);
  const filesR = await run(repoPath, ['show', '--name-status', '--pretty=format:', hash]);
  if (!msg.ok) return { error: msg.stderr.trim() };
  const [hashFull, author, date, ...bodyLines] = msg.stdout.split('\n');
  const changed = [];
  for (const line of filesR.stdout.split('\n')) {
    if (!line.trim()) continue;
    const parts = line.split('\t').filter(Boolean);
    if (parts.length >= 2) changed.push({ status: parts[0], file: parts[parts.length - 1] });
  }
  return { hash: hashFull, author, date, body: bodyLines.join('\n').trim(), changed };
}

// All tracked files, plus untracked ones so the tree is complete.
async function files(repoPath) {
  const r = await run(repoPath, ['ls-files', '-z']);
  if (!r.ok) return { error: r.stderr.trim() };
  const set = new Set(r.stdout.split('\0').filter(Boolean));
  const st = await status(repoPath);
  for (const u of st.untracked || []) set.add(u.file.endsWith('/') ? u.file.slice(0, -1) : u.file);
  return [...set].sort();
}

// Content of one tracked or untracked file, for the whole-file view in the
// diff pane. Binary files (null byte in the first 8 KiB) and files over
// 2 MB are reported instead of returned.
async function readFile(repoPath, relPath) {
  const root = path.resolve(repoPath);
  const full = path.resolve(repoPath, relPath);
  if (!full.startsWith(root + path.sep)) return { error: 'Path outside repository' };
  // A symlink inside the repo could point outside it; realpath both sides so
  // the containment check holds for links too, before anything is read.
  try {
    const [realRoot, realFull] = await Promise.all([fsp.realpath(root), fsp.realpath(full)]);
    if (!realFull.startsWith(realRoot + path.sep)) return { error: 'Path outside repository' };
  } catch { /* unreadable link: readFile below reports the error */ }
  let buf;
  try { buf = await fsp.readFile(full); } catch (e) { return { error: String(e.message) }; }
  if (buf.subarray(0, 8192).includes(0)) return { binary: true };
  if (buf.length > 2 * 1024 * 1024) return { error: `File too large to display (${(buf.length / 1024 / 1024).toFixed(1)} MB)` };
  return { text: buf.toString('utf8') };
}

// Unified diff for the given paths; cached=true diffs the staged (index) state.
async function diff(repoPath, paths, cached = false, full = false) {
  if (!paths.length) return { text: '' };
  const args = ['diff', '--no-color'];
  // Whole file(s): a huge unified context shows every line, changed lines
  // keep their +/- and red/green marking, context lines stay plain.
  if (full) args.push('--unified=100000');
  if (cached) args.push('--cached');
  args.push('--');
  args.push(...paths);
  const r = await run(repoPath, args);
  return r.ok ? { text: r.stdout } : { error: r.stderr.trim() };
}

// Unified diff introduced by one commit (patch only, no commit message),
// optionally limited to the given paths.
async function commitDiff(repoPath, hash, paths = [], full = false) {
  const args = ['show', '--no-color', '--format='];
  if (full) args.push('--unified=100000');
  args.push(hash);
  if (paths.length) { args.push('--'); args.push(...paths); }
  const r = await run(repoPath, args);
  return r.ok ? { text: r.stdout } : { error: r.stderr.trim() };
}

// Full diff between two branches, three-dot: the changes on `to`'s side
// since the merge base with `from`, i.e. what merging `to` into `from`
// would bring in. Used by the behind view.
async function branchDiff(repoPath, from, to, full = false) {
  const args = ['diff', '--no-color'];
  if (full) args.push('--unified=100000');
  args.push(`${from}...${to}`);
  const r = await run(repoPath, args);
  return r.ok ? { text: r.stdout } : { error: r.stderr.trim() };
}

// Revert (discard) the given paths' changes back to HEAD: tracked files are
// restored, staged-new and untracked files are removed from index and disk.
async function revert(repoPath, paths) {
  if (!paths.length) return { ok: true };
  const st = await status(repoPath);
  const untracked = new Set((st.untracked || []).map((u) => u.file.replace(/\/$/, '')));
  const added = new Set((st.staged || []).filter((x) => x.status === 'A').map((x) => x.file));
  const base = paths.map((p) => p.replace(/\/$/, ''));
  const fresh = base.filter((p) => untracked.has(p) || added.has(p));
  const tracked = base.filter((p) => !fresh.includes(p));
  let ok = true;
  let error = '';
  if (tracked.length) {
    const r = await mutating(repoPath, ['checkout', '-q', 'HEAD', '--', ...tracked]);
    if (!r.ok) { ok = false; error = r.stderr.trim(); }
  }
  if (fresh.length) {
    // staged-new files first leave the index; untracked ones are just deleted
    const r = await mutating(repoPath, ['clean', '-q', '-f', '-d', '--', ...fresh]);
    if (!r.ok) { ok = false; error = r.stderr.trim(); }
    const still = fresh.filter((p) => added.has(p));
    if (still.length) {
      const r2 = await mutating(repoPath, ['rm', '-q', '-f', '--', ...still]);
      if (!r2.ok && ok) { ok = false; error = r2.stderr.trim(); }
    }
  }
  return { ok, error };
}

// Create a commit that undoes the given commit's changes.
async function revertCommit(repoPath, hash) {
  const r = await mutating(repoPath, ['revert', '--no-edit', hash], 120000);
  const conflicted = !r.ok && /conflict/i.test(r.stdout + r.stderr);
  return { ok: r.ok, error: r.stderr.trim(), output: (r.stdout || '').trim(), conflicted };
}

// Undo the last commit: move HEAD back one commit, keeping its changes in
// the working tree (a plain mixed reset, not --hard). Only allowed while the
// last commit is unpushed, so nothing is rewritten that others may already
// have.
async function undoLastCommit(repoPath, hash) {
  const unpushed = await unpushedHashes(repoPath);
  const head = await run(repoPath, ['rev-parse', '--short', 'HEAD']);
  if (!head.ok) return { ok: false, error: head.stderr.trim() };
  if (hash && hash !== head.stdout.trim()) {
    return { ok: false, error: 'only the last commit can be undone' };
  }
  if (!unpushed.includes(head.stdout.trim())) {
    return { ok: false, error: 'the last commit is already pushed and cannot be undone' };
  }
  // mixed reset: HEAD moves back, the commit's changes stay in the tree
  const r = await mutating(repoPath, ['reset', 'HEAD~1']);
  return { ok: r.ok, error: r.stderr.trim(), output: (r.stdout || '').trim() };
}

// A copied commit can be pasted into a repo when that repo actually has the
// commit object: true for the same repo and for forks/clones that share its
// history (fetched it). With a source repo, fall back to checking whether one
// of the source repo's remote branches contains the commit, so shas from a
// different repo (same history, fetched from the same remote) still work.
// hashes is a single sha or an array of shas: every commit must exist in the
// target repo (or be reachable from a branch of the source repo).
async function canCherryPick(repoPath, hashes, sourceRepoPath) {
  const list = Array.isArray(hashes) ? hashes : [hashes];
  for (const hash of list) {
    const r = await run(repoPath, ['cat-file', '-e', `${hash}^{commit}`]);
    if (r.ok) continue;
    if (!sourceRepoPath || sourceRepoPath === repoPath) return false;
    const s = await run(sourceRepoPath, ['branch', '-r', '--contains', hash]);
    if (!(s.ok && s.stdout.trim())) return false;
  }
  return true;
}

// Fetch the commit into the target repo when it is missing there: find a
// remote branch of the source repo that contains it, get that remote's URL,
// and fetch the branch (into FETCH_HEAD, without tags or a merge).
async function fetchCommit(repoPath, hash, sourceRepoPath) {
  // Preferred: a local branch of the source repo that contains the commit.
  // Fetching from the source repo's own path works offline and always has the
  // object, even when the branch was never pushed.
  const l = await run(sourceRepoPath, ['branch', '--contains', hash, '--format=%(refname:short)']);
  if (l.ok) {
    const locals = l.stdout.split('\n').map((x) => x.trim()).filter(Boolean);
    if (locals.length) {
      const r = await mutating(repoPath, ['fetch', '--no-tags', sourceRepoPath, locals[0]], 300000);
      if (r.ok) return { ok: true };
    }
  }
  // Fallback: a remote branch of the source repo. Fetch by URL, using the
  // branch name without the remote prefix (origin/x is a local tracking ref,
  // the remote itself only knows x).
  const s = await run(sourceRepoPath, ['branch', '-r', '--contains', hash, '--format=%(refname:short)']);
  if (!s.ok) return { ok: false, error: s.stderr.trim() };
  const refs = s.stdout.split('\n').map((x) => x.trim()).filter(Boolean);
  const branches = refs.filter((x) => !x.endsWith('/HEAD'));
  if (!branches.length) return { ok: false, error: `No branch of the source repo contains ${hash.slice(0, 8)}.` };
  const branch = branches.find((x) => x.startsWith('origin/')) || branches[0];
  const remote = branch.slice(0, branch.lastIndexOf('/'));
  const ref = branch.slice(branch.lastIndexOf('/') + 1);
  const u = await run(sourceRepoPath, ['remote', 'get-url', remote]);
  if (!u.ok) return { ok: false, error: u.stderr.trim() };
  const r = await mutating(repoPath, ['fetch', '--no-tags', u.stdout.trim(), ref], 300000);
  return { ok: r.ok, error: r.stderr.trim() };
}

// Cherry-pick the given commit onto the currently checked-out branch. When the
// commit object is missing locally, fetch it from the source repo's remote
// first (git shas are repo-local, so a sha copied from another repo needs its
// object fetched before it can be picked).
async function cherryPick(repoPath, hashes, sourceRepoPath) {
  const list = Array.isArray(hashes) ? hashes : [hashes];
  for (const hash of list) {
    let r = await run(repoPath, ['cat-file', '-e', `${hash}^{commit}`]);
    if (!r.ok && sourceRepoPath && sourceRepoPath !== repoPath) {
      const f = await fetchCommit(repoPath, hash, sourceRepoPath);
      if (!f.ok) return { ok: false, error: f.error || f.stderr || 'Could not fetch the commit from the source repo.' };
    }
  }
  // One commit per call, oldest first. A commit whose changes are already on
  // this branch makes git stop with "cherry-pick is now empty"; that pick is
  // skipped (git cherry-pick --skip) and the rest of the batch continues. A
  // conflict stops the batch for manual resolution, as before.
  const applied = [];
  const skipped = [];
  for (const hash of list) {
    const r = await mutating(repoPath, ['cherry-pick', hash], 120000);
    if (r.ok) { applied.push(hash); continue; }
    const out = `${r.stdout || ''}\n${r.stderr || ''}`;
    if (/cherry-pick is now empty/i.test(out)) {
      const s = await mutating(repoPath, ['cherry-pick', '--skip']);
      if (!s.ok) return { ok: false, error: s.stderr.trim(), applied, skipped };
      skipped.push(hash);
      continue;
    }
    return {
      ok: false,
      error: r.stderr.trim(),
      output: (r.stdout || '').trim(),
      conflicted: /conflict/i.test(out),
      applied,
      skipped,
    };
  }
  return { ok: true, applied, skipped };
}

// The repo's stashes, most recent first ("stash@{0}: ..." lines).
async function stashList(repoPath) {
  const r = await run(repoPath, ['stash', 'list']);
  return r.ok ? r.stdout.split('\n').filter(Boolean) : [];
}

// Set changes aside in a stash. With paths, only those files are stashed
// (untracked included); with no paths, everything changed.
async function stash(repoPath, paths = []) {
  const args = ['stash', 'push', '-u'];
  if (paths.length) { args.push('--'); args.push(...paths); }
  const r = await mutating(repoPath, args, 120000);
  return { ok: r.ok, error: r.stderr.trim(), output: (r.stdout || '').trim() };
}

// Apply and remove the latest stash.
async function stashPop(repoPath) {
  const r = await mutating(repoPath, ['stash', 'pop'], 120000);
  const conflicted = !r.ok && /conflict/i.test(r.stdout + r.stderr);
  return { ok: r.ok, error: r.stderr.trim(), output: (r.stdout || '').trim(), conflicted };
}

// Throw away the latest stash without applying it.
async function stashDrop(repoPath) {
  const r = await mutating(repoPath, ['stash', 'drop']);
  return { ok: r.ok, error: r.stderr.trim(), output: (r.stdout || '').trim() };
}

// Short hashes of the commits on HEAD that the push target does not have
// yet: @{push} when configured, else the upstream @{u}, else every commit
// (push would create the upstream). Drives the orange "unpushed" arrow.
async function unpushedHashes(repoPath) {
  let range = 'HEAD';
  const push = await run(repoPath, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{push}']);
  const pushName = push.ok ? push.stdout.trim() : '';
  if (pushName && !pushName.startsWith('@{')) {
    range = `${pushName}..HEAD`;
  } else {
    const up = await run(repoPath, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
    const upName = up.ok ? up.stdout.trim() : '';
    if (upName && !upName.startsWith('@{')) range = `${upName}..HEAD`;
  }
  const r = await run(repoPath, ['log', '--format=%h', range]);
  return r.ok ? r.stdout.split('\n').filter(Boolean) : [];
}

module.exports = {
  run, isRepo, findRepos, rememberScan, cloneRepo, status, stage, unstage, commit,
  push, pull, fetchAll, log, logRange, show, files, readFile, diff, commitDiff, branchDiff,
  branches, checkout, createBranch, deleteBranch, merge, mergeBranchNames, resolveConflict,
  revert, revertCommit, undoLastCommit, cherryPick, canCherryPick, stashList, stash, stashPop, stashDrop,
  unpushedHashes, onOp, getOpLog,
};
