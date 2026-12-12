'use strict';
const { app, BrowserWindow, ipcMain, dialog, Menu, clipboard } = require('electron');
const { execFile, execSync } = require('child_process');
const path = require('path');
const fs = require('fs/promises');
const git = require('./lib/git');

let win = null;

// On startup, terminate every process of any other running instance of this
// app first: its main process and all of its helpers (GPU, renderer,
// network), so a fresh launch never ends up next to a stale one and never
// fights it for the debug port. Candidates come from the command line, but a
// pid is only killed when its executable really is one of the app's own
// binaries, so launcher shells that merely mention the app path are not
// touched. Our own pid is never killed.
function killOtherInstances() {
  try {
    const out = execSync('pgrep -f "GitNest.app/Contents/"', { encoding: 'utf8' });
    const pids = out
      .split('\n')
      .map((s) => parseInt(s, 10))
      .filter((pid) => pid && pid !== process.pid);
    const killed = [];
    for (const pid of pids) {
      let comm = '';
      try { comm = execSync(`ps -o comm= -p ${pid}`, { encoding: 'utf8' }).trim(); } catch { continue; }
      if (comm.includes('GitNest.app/Contents/')) {
        try { process.kill(pid, 'SIGTERM'); killed.push(pid); } catch { /* already gone */ }
      }
    }
    if (!killed.length) return;
    // Give them a moment to exit so they release ports and files before we
    // carry on starting up.
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const alive = killed.filter((pid) => {
        try { process.kill(pid, 0); return true; } catch { return false; }
      });
      if (!alive.length) return;
      execSync('sleep 0.1');
    }
  } catch { /* pgrep found nothing or the platform has no pgrep: nothing to do */ }
}
killOtherInstances();

// Last commits copied with "Copy cherry pick" in the history popup: their
// repo, shas (oldest first) and time. "Paste cherry pick" uses them in any
// repo that has the commits.
let cherryClipboard = null;

function configPath() {
  return path.join(app.getPath('userData'), 'gitnest-config.json');
}

async function readConfig() {
  try {
    return JSON.parse(await fs.readFile(configPath(), 'utf8'));
  } catch {
    return { roots: [], excluded: [] };
  }
}

async function writeConfig(cfg) {
  await fs.writeFile(configPath(), JSON.stringify(cfg, null, 2), 'utf8');
}

// Open a file in the user's chosen editor ('default' or a command/app path).
function execDetached(cmd, args) {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { detached: process.platform !== 'win32', stdio: 'ignore' },
      (err) => resolve(!err));
    child.on('error', () => resolve(false));
    child.unref();
  });
}

async function openInEditor(repo, relPath) {
  const full = path.join(repo, relPath);
  const cfg = await readConfig();
  const editor = ((cfg.editor || 'default') + '').trim() || 'default';
  let ok = false;
  if (editor === 'default') {
    if (process.platform === 'darwin') ok = await execDetached('open', [full]);
    else if (process.platform === 'win32') ok = await execDetached('cmd', ['/c', 'start', '', full]);
    else ok = await execDetached('xdg-open', [full]);
  } else if (process.platform === 'darwin' && /\.app\/?$/i.test(editor)) {
    ok = await execDetached('open', ['-a', editor.replace(/\/+$/, ''), full]);
  } else {
    const parts = editor.split(/\s+/);
    ok = await execDetached(parts[0], [...parts.slice(1), full]);
  }
  return ok ? { ok: true } : { ok: false, error: `Could not open "${editor}". Check it in Settings.` };
}

// Build the repo tree for all configured roots. Every found repo becomes a
// node; a repo nested inside another repo becomes a child of its nearest
// ancestor repo, so nap and nap/modules/... appear as parent and children.
async function buildTree(roots, excluded = []) {
  const isExcluded = (p) => excluded.some((e) => p === e || p.startsWith(e + path.sep));
  const tree = [];
  for (const root of roots) {
    if (isExcluded(root)) continue;
    let found = [];
    try {
      found = await git.findRepos(root);
    } catch {
      found = [];
    }
    // repos hidden through Remove Repository (and everything nested in them)
    found = found.filter((rp) => !isExcluded(rp));
    const rootNode = {
      name: path.basename(root) || root,
      path: root,
      isRepo: await git.isRepo(root),
      children: [],
    };
    const repoNodes = new Map(); // repo path -> node
    for (const rp of found) {
      if (rp === root) continue; // the root itself is the rootNode, don't duplicate it
      repoNodes.set(rp, { name: path.basename(rp), path: rp, isRepo: true, children: [] });
    }
    for (const rp of found) {
      if (rp === root) continue;
      const node = repoNodes.get(rp);
      let parent = path.dirname(rp);
      let attached = false;
      while (parent === root || parent.startsWith(root + path.sep)) {
        if (repoNodes.has(parent)) {
          repoNodes.get(parent).children.push(node);
          attached = true;
          break;
        }
        const next = path.dirname(parent);
        if (next === parent) break;
        parent = next;
      }
      if (!attached) rootNode.children.push(node);
    }
    tree.push(rootNode);
  }
  return tree;
}

function registerHandlers() {
  ipcMain.handle('config:get', () => readConfig());

  ipcMain.handle('roots:add', async (e, p) => {
    p = path.resolve(p); // pickers may hand back trailing slashes etc.
    // Only folders that are a git repo themselves or contain one (nested, up
    // to 5 levels deep) can be added as a root; anything else would only
    // ever show an empty, unselectable tree.
    let found = [];
    try {
      found = await git.findRepos(p);
    } catch {
      found = [];
    }
    if (!found.length) {
      return { ok: false, error: `"${p}" contains no git repository: the folder itself is not a repo and no nested repo was found inside.` };
    }
    const cfg = await readConfig();
    if (!cfg.roots.includes(p)) cfg.roots.push(p);
    await writeConfig(cfg);
    return { ok: true, roots: cfg.roots };
  });

  ipcMain.handle('repos:remove', async (e, pRaw) => {
    const p = path.resolve(pRaw); // must match how the root was stored
    const cfg = await readConfig();
    if (cfg.roots.includes(p)) {
      // a configured root: drop it from the list entirely (and clear any
      // stale exclusion of it, so re-adding the same folder works)
      cfg.roots = cfg.roots.filter((r) => r !== p);
      if (Array.isArray(cfg.excluded)) cfg.excluded = cfg.excluded.filter((x) => x !== p);
    } else {
      // a nested repo: keep the root, hide this repo (and its nested repos)
      if (!Array.isArray(cfg.excluded)) cfg.excluded = [];
      if (!cfg.excluded.includes(p)) cfg.excluded.push(p);
    }
    await writeConfig(cfg);
    return cfg;
  });

  ipcMain.handle('repos:clone', async (e, url, destParent, name, addRoot) => {
    // Toolbar clone: no destination given, clone next to the first root and
    // add the clone as a tree root. Clone-here: destParent is the selected
    // directory; the clone shows up nested inside it on the next scan.
    let dest = destParent;
    if (!dest) {
      const cfg = await readConfig();
      if (!cfg.roots.length) {
        return { ok: false, error: 'Add a repository first: there is no root folder to clone next to.' };
      }
      dest = path.dirname(path.resolve(cfg.roots[0]));
    }
    const onProgress = (d) => { if (!e.sender.isDestroyed()) e.sender.send('clone:progress', d); };
    const r = await git.cloneRepo(url, dest, name, onProgress);
    if (r.ok && addRoot) {
      const cfg = await readConfig();
      if (!cfg.roots.includes(r.path)) cfg.roots.push(r.path);
      await writeConfig(cfg);
    }
    return r;
  });

  // (folder picking reuses the existing dialog:pickFolder handler)

  // Right-click menu on a directory row in the repo tree.
  ipcMain.handle('menu:tree', async (e) => {
    let picked = null;
    const menu = Menu.buildFromTemplate([
      { label: 'Clone here…', click: () => { picked = 'clone'; } },
    ]);
    return await new Promise((resolve) => {
      menu.on('menu-will-close', () => setTimeout(() => resolve(picked), 0));
      menu.popup({ window: BrowserWindow.fromWebContents(e.sender) });
    });
  });

  ipcMain.handle('dialog:pickFolder', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });

  // Pick an editor application: on macOS an .app bundle, elsewhere an executable.
  ipcMain.handle('dialog:pickEditor', async () => {
    const r = await dialog.showOpenDialog(win, {
      properties: ['openFile', 'openDirectory'],
      filters: [{ name: 'Applications / executables', extensions: ['app', 'exe', '*'] }],
    });
    return r.canceled ? null : r.filePaths[0];
  });

  ipcMain.handle('config:set', async (e, patch) => {
    const cfg = await readConfig();
    Object.assign(cfg, patch);
    await writeConfig(cfg);
    return cfg;
  });

  ipcMain.handle('git:oplog', () => git.getOpLog());
  git.onOp((entry) => {
    for (const w of BrowserWindow.getAllWindows()) {
      w.webContents.send('git:op', entry);
    }
  });

  ipcMain.handle('repo:branches', (e, repo) => git.branches(repo));
  ipcMain.handle('repo:checkout', (e, repo, name) => git.checkout(repo, name));
  ipcMain.handle('repo:createbranch', (e, repo, name) => git.createBranch(repo, name));
  ipcMain.handle('repo:deletebranch', (e, repo, name) => git.deleteBranch(repo, name));
  ipcMain.handle('repo:merge', (e, repo, name) => git.merge(repo, name));
  ipcMain.handle('repo:revert', (e, repo, paths) => git.revert(repo, paths));
  ipcMain.handle('repo:revertcommit', (e, repo, hash) => git.revertCommit(repo, hash));
  ipcMain.handle('repo:undolastcommit', (e, repo) => git.undoLastCommit(repo));
  ipcMain.handle('repo:cherrypick', (e, repo, hash, sourceRepo) => git.cherryPick(repo, hash, sourceRepo || null));
  ipcMain.handle('repo:stashlist', (e, repo) => git.stashList(repo));
  ipcMain.handle('repo:stash', (e, repo, paths) => git.stash(repo, paths || []));
  ipcMain.handle('repo:stashpop', (e, repo) => git.stashPop(repo));
  ipcMain.handle('repo:stashdrop', (e, repo) => git.stashDrop(repo));


  // Popup menu on a history row. In behind mode the action is cherry-pick,
  // otherwise revert. Every mode also offers "Copy cherry pick" (remembers
  // the commit and puts its sha on the clipboard) and "Paste cherry pick",
  // enabled only when the copied commit exists in this repo (same repo or a
  // fork/clone sharing its history). Normal mode adds "Undo commit", enabled
  // only for the last commit while it is unpushed. Resolves to 'revert',
  // 'undo', 'cherry', 'copy', 'paste' or null when dismissed by clicking
  // elsewhere.
  // multiCount > 1: several commits are selected, so the menu offers only
  // "Copy cherry pick" (pasting a batch happens from a single-commit popup).
  ipcMain.handle('menu:history', async (e, repo, hash, subject, behind, multiCount) => {
    const clipHashes = cherryClipboard ? cherryClipboard.hashes : null;
    const pasteOk = clipHashes
      ? await git.canCherryPick(repo, clipHashes, cherryClipboard.repo) : false;
    let picked = null;
    if (multiCount > 1) {
      const menu = Menu.buildFromTemplate([{
        label: `Copy cherry pick (${multiCount} commits)`,
        click: () => { picked = 'copy'; },
      }]);
      return await new Promise((resolve) => {
        menu.on('menu-will-close', () => setTimeout(() => resolve(picked), 0));
        menu.popup({ window: BrowserWindow.fromWebContents(e.sender) });
      });
    }
    // Undo commit: only the last commit, only while unpushed
    let undoOk = false;
    if (!behind) {
      const head = await git.run(repo, ['rev-parse', '--short', 'HEAD']);
      undoOk = head.ok && head.stdout.trim() === hash
        && (await git.unpushedHashes(repo)).includes(hash);
    }
    const template = [];
    if (behind) {
      template.push({
        label: `Cherry-pick commit ${hash} ("${(subject || '').slice(0, 60)}")`,
        click: () => { picked = 'cherry'; },
      });
    } else {
      template.push({
        label: `Revert commit ${hash} ("${(subject || '').slice(0, 60)}")`,
        click: () => { picked = 'revert'; },
      });
      template.push({
        label: `Undo commit ${hash} ("${(subject || '').slice(0, 60)}")`,
        enabled: undoOk,
        click: () => { picked = 'undo'; },
      });
    }
    template.push(
      { type: 'separator' },
      {
        label: 'Copy cherry pick',
        click: () => { picked = 'copy'; },
      },
      {
        label: `Paste cherry pick${clipHashes ? ` (${clipHashes[0].slice(0, 8)}${clipHashes.length > 1 ? ` +${clipHashes.length - 1} more` : ''})` : ''}`,
        enabled: pasteOk,
        click: () => { picked = 'paste'; },
      },
    );
    return await new Promise((resolve) => {
      const menu = Menu.buildFromTemplate(template);
      menu.on('menu-will-close', () => setTimeout(() => resolve(picked), 0));
      menu.popup({ window: BrowserWindow.fromWebContents(e.sender) });
    });
  });

  // "Copy cherry pick": remember the commits for "Paste cherry pick" in any
  // repo and put their shas on the system clipboard (oldest first).
  ipcMain.handle('cherry:copy', (e, repo, hashes) => {
    const list = Array.isArray(hashes) ? hashes : [hashes];
    cherryClipboard = { repo, hashes: list, hash: list[0], time: Date.now() };
    clipboard.writeText(list.join(' '));
    return true;
  });
  ipcMain.handle('cherry:clipboard', () => cherryClipboard);

  // Popup menu on a changes row: commit the selection (uses the commit
  // message box) or discard its changes. Resolves to 'commit', 'revert' or
  // Popup menu on the changes list: commit, revert, and stash actions.
  // Stash sets ONLY the selected (staged) files aside; Unstash applies and
  // removes the latest stash; Discard throws the latest stash away.
  ipcMain.handle('menu:changes', async (e, repo, n, merging) => {
    const stashes = await git.stashList(repo);
    return await new Promise((resolve) => {
      let picked = null;
      const menu = Menu.buildFromTemplate([
        { label: `Commit ${n} file(s)`, click: () => { picked = 'commit'; } },
        // While a merge is in progress the staged files belong to the merge:
        // reverting them destroys it, so the option is off.
        { label: `Revert changes in ${n} file(s)`, enabled: !merging, click: () => { picked = 'revert'; } },
        { type: 'separator' },
        { label: n ? `Stash ${n} selected file(s)` : 'Stash', enabled: !!n, click: () => { picked = 'stash'; } },
        { label: `Unstash${stashes.length ? ` (${stashes.length} in total)` : ''}`, enabled: !!stashes.length, click: () => { picked = 'unstash'; } },
        { label: `Discard stash${stashes.length ? ` (${stashes.length} in total)` : ''}`, enabled: !!stashes.length, click: () => { picked = 'drop'; } },
      ]);
      menu.on('menu-will-close', () => setTimeout(() => resolve(picked), 0));
      menu.popup({ window: BrowserWindow.fromWebContents(e.sender) });
    });
  });

  ipcMain.handle('repo:resolveconflict', (e, repo, file, side) => git.resolveConflict(repo, file, side));

  // Right-click on a conflicted change: resolve by taking one branch's
  // contents, or open the file in the editor for manual resolution.
  ipcMain.handle('menu:conflict', async (e, repo, file) => {
    const names = await git.mergeBranchNames(repo);
    return await new Promise((resolve) => {
      let picked = null;
      const menu = Menu.buildFromTemplate([
        { label: `Take contents from ${names.ours} (ours)`, click: () => { picked = 'ours'; } },
        { label: `Take contents from ${names.theirs} (theirs)`, click: () => { picked = 'theirs'; } },
        { type: 'separator' },
        { label: 'Resolve manually in editor', click: () => { picked = 'manual'; } },
      ]);
      menu.on('menu-will-close', () => setTimeout(() => resolve(picked), 0));
      menu.popup({ window: BrowserWindow.fromWebContents(e.sender) });
    });
  });

  ipcMain.handle('repo:openineditor', (e, repo, relPath) => openInEditor(repo, relPath));

  ipcMain.handle('menu:diff', async (e) => {
    return await new Promise((resolve) => {
      let picked = null;
      const menu = Menu.buildFromTemplate([
        { label: 'Changes only', click: () => { picked = 'asis'; } },
        { label: 'Whole file(s) with changes', click: () => { picked = 'full'; } },
      ]);
      menu.on('menu-will-close', () => setTimeout(() => resolve(picked), 0));
      menu.popup({ window: BrowserWindow.fromWebContents(e.sender) });
    });
  });

  ipcMain.handle('repos:scan', async () => {
    const cfg = await readConfig();
    return buildTree(cfg.roots, cfg.excluded || []);
  });

  // Batched dirty-state for every repo in the tree: one call from the renderer.
  ipcMain.handle('repos:statuses', async (e, repoPaths) => {
    const out = {};
    await Promise.all((repoPaths || []).map(async (rp) => {
      const s = await git.status(rp);
      out[rp] = s.error
        ? { dirty: 0, error: s.error }
        : { branch: s.branch, upstream: s.upstream, ahead: s.ahead, behind: s.behind, dirty: s.dirty };
    }));
    return out;
  });

  ipcMain.handle('repo:status', (e, repo) => git.status(repo));
  ipcMain.handle('repo:files', (e, repo) => git.files(repo));
  ipcMain.handle('repo:readfile', (e, repo, relPath) => git.readFile(repo, relPath));
  ipcMain.handle('repo:stage', (e, repo, paths) => git.stage(repo, paths));
  ipcMain.handle('repo:unstage', (e, repo, paths) => git.unstage(repo, paths));
  ipcMain.handle('repo:commit', (e, repo, message, opts) => git.commit(repo, message, opts || {}));
  ipcMain.handle('repo:push', (e, repo) => git.push(repo));
  ipcMain.handle('repo:pull', (e, repo) => git.pull(repo));
  ipcMain.handle('repo:fetch', (e, repo) => git.fetchAll(repo));
  ipcMain.handle('repo:log', (e, repo, paths) => git.log(repo, 0, paths || []));
  ipcMain.handle('repo:unpushed', (e, repo) => git.unpushedHashes(repo));
  ipcMain.handle('repo:logrange', (e, repo, range) => git.logRange(repo, range));
  ipcMain.handle('repo:show', (e, repo, hash) => git.show(repo, hash));
  ipcMain.handle('repo:diff', (e, repo, paths, cached, full) => git.diff(repo, paths, cached, full));
  ipcMain.handle('repo:commitdiff', (e, repo, hash, paths, full) => git.commitDiff(repo, hash, paths || [], full));
  ipcMain.handle('repo:branchdiff', (e, repo, from, to, full) => git.branchDiff(repo, from, to, full));
}

function createWindow() {
  win = new BrowserWindow({
    width: 1500,
    height: 950,
    minWidth: 1100,
    minHeight: 650,
    title: 'GitNest',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // default UI scaling: everything 10% larger than the CSS pixel sizes
  win.webContents.on('did-finish-load', () => win.webContents.setZoomFactor(1.1));
  win.on('closed', () => { win = null; });
}

app.whenReady().then(() => {
  registerHandlers();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
