'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('gitnest', {
  getConfig: () => ipcRenderer.invoke('config:get'),
  addRoot: (p) => ipcRenderer.invoke('roots:add', p),
  removeRepo: (p) => ipcRenderer.invoke('repos:remove', p),
  pickFolder: () => ipcRenderer.invoke('dialog:pickFolder'),
  clone: (url, destParent, name, addRoot) => ipcRenderer.invoke('repos:clone', url, destParent, name, addRoot),
  onCloneProgress: (cb) => {
    const h = (e, d) => cb(d);
    ipcRenderer.on('clone:progress', h);
    return () => ipcRenderer.removeListener('clone:progress', h);
  },
  menuTree: () => ipcRenderer.invoke('menu:tree'),
  scan: () => ipcRenderer.invoke('repos:scan'),
  statuses: (paths) => ipcRenderer.invoke('repos:statuses', paths),
  status: (repo) => ipcRenderer.invoke('repo:status', repo),
  files: (repo) => ipcRenderer.invoke('repo:files', repo),
  readFile: (repo, relPath) => ipcRenderer.invoke('repo:readfile', repo, relPath),
  stage: (repo, paths) => ipcRenderer.invoke('repo:stage', repo, paths),
  unstage: (repo, paths) => ipcRenderer.invoke('repo:unstage', repo, paths),
  commit: (repo, message, opts) => ipcRenderer.invoke('repo:commit', repo, message, opts),
  push: (repo) => ipcRenderer.invoke('repo:push', repo),
  pull: (repo) => ipcRenderer.invoke('repo:pull', repo),
  fetch: (repo) => ipcRenderer.invoke('repo:fetch', repo),
  log: (repo, paths) => ipcRenderer.invoke('repo:log', repo, paths),
  unpushed: (repo) => ipcRenderer.invoke('repo:unpushed', repo),
  logRange: (repo, range) => ipcRenderer.invoke('repo:logrange', repo, range),
  show: (repo, hash) => ipcRenderer.invoke('repo:show', repo, hash),
  diff: (repo, paths, cached, full) => ipcRenderer.invoke('repo:diff', repo, paths, cached, full),
  commitDiff: (repo, hash, paths, full) => ipcRenderer.invoke('repo:commitdiff', repo, hash, paths, full),
  branchDiff: (repo, from, to, full) => ipcRenderer.invoke('repo:branchdiff', repo, from, to, full),
  popupDiffMenu: () => ipcRenderer.invoke('menu:diff'),
  branches: (repo) => ipcRenderer.invoke('repo:branches', repo),
  checkout: (repo, name) => ipcRenderer.invoke('repo:checkout', repo, name),
  createBranch: (repo, name) => ipcRenderer.invoke('repo:createbranch', repo, name),
  deleteBranch: (repo, name) => ipcRenderer.invoke('repo:deletebranch', repo, name),
  merge: (repo, name) => ipcRenderer.invoke('repo:merge', repo, name),
  revert: (repo, paths) => ipcRenderer.invoke('repo:revert', repo, paths),
  revertCommit: (repo, hash) => ipcRenderer.invoke('repo:revertcommit', repo, hash),
  undoLastCommit: (repo) => ipcRenderer.invoke('repo:undolastcommit', repo),
  cherryPick: (repo, hash, sourceRepo) => ipcRenderer.invoke('repo:cherrypick', repo, hash, sourceRepo),
  stashList: (repo) => ipcRenderer.invoke('repo:stashlist', repo),
  stash: (repo, paths) => ipcRenderer.invoke('repo:stash', repo, paths),
  stashPop: (repo) => ipcRenderer.invoke('repo:stashpop', repo),
  stashDrop: (repo) => ipcRenderer.invoke('repo:stashdrop', repo),
  popupHistoryMenu: (repo, hash, subject, behind, multiCount) => ipcRenderer.invoke('menu:history', repo, hash, subject, behind, multiCount),
  copyCherry: (repo, hashes) => ipcRenderer.invoke('cherry:copy', repo, hashes),
  getCherryClipboard: () => ipcRenderer.invoke('cherry:clipboard'),
  popupChangesMenu: (repo, n, merging) => ipcRenderer.invoke('menu:changes', repo, n, merging),
  openInEditor: (repo, relPath) => ipcRenderer.invoke('repo:openineditor', repo, relPath),
  resolveConflict: (repo, file, side) => ipcRenderer.invoke('repo:resolveconflict', repo, file, side),
  popupConflictMenu: (repo, file) => ipcRenderer.invoke('menu:conflict', repo, file),
  getOpLog: () => ipcRenderer.invoke('git:oplog'),
  onOp: (cb) => {
    const h = (e, entry) => cb(entry);
    ipcRenderer.on('git:op', h);
    return () => ipcRenderer.removeListener('git:op', h);
  },
  setConfig: (patch) => ipcRenderer.invoke('config:set', patch),
  pickEditor: () => ipcRenderer.invoke('dialog:pickEditor'),
});
