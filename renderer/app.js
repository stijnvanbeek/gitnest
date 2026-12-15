'use strict';
const api = window.gitnest;

const state = {
  tree: [],            // [{name, path, isRepo, children}]
  repoPaths: [],       // flat list of all repo paths
  statuses: {},        // repoPath -> {dirty, branch, ahead, behind}
  selected: null,      // repoPath
  expanded: new Set(), // repoPath / folder keys that are expanded
  fileTrees: {},       // repoPath -> built file tree
  log: [],
  selectedCommit: null,
  selectedCommits: new Set(), // multi-select in the history (mod/shift click)
  logAnchor: null,            // anchor commit for shift-click ranges
  selectedFile: null,  // repo-relative path of the file selected in the tree
  currentBranch: null, // checked-out branch of the selected repo
  behindBranch: null,  // branch picked in the dropdown when the pane shows behind-commits
  branchPick: null,    // {repo, name}: branch picked in the dropdown, kept across auto-refresh
  logError: null,      // error from the last behind-log fetch, if any
  logTruncated: false, // history list hit the 100-commit display cap
  logTotal: null,      // real commit count behind the list, when known
  logSig: null,        // hash signature of the rendered log, to skip redundant rebuilds
  logCache: new Map(), // repoPath -> { entries, truncated, total, sig }: instant history on reselect
  logQuery: '',        // history search text; filters the rows in the log list
  unpushed: new Set(), // short hashes of commits the push target does not have yet
  selection: new Set(),// change keys: "staged:<file>" | "unstaged:<file>" | "untracked:<file>"
  anchor: null,        // last clicked key, for shift-range selection
  rowOrder: [],        // keys in display order, for shift-range selection
  lastStatus: null,    // last status result, to know which files are untracked
  lastRepoClick: null, // {path, time} for double-click detection that survives tree re-renders
  lastFileClick: null, // {repoPath, relPath, time} for double-click detection on tree file rows
  changeCursor: null,  // row key the arrow keys move through the changes list
  diffFull: false,     // diff panel: whole file(s) with changes instead of hunks only
};

const $ = (id) => document.getElementById(id);

// ---------- helpers ----------

function relDate(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return iso;
  const s = (Date.now() - d.getTime()) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d ago`;
  return d.toISOString().slice(0, 10);
}

function esc(s) {
  const div = document.createElement('div');
  div.textContent = s == null ? '' : String(s);
  return div.innerHTML;
}

function collectRepoPaths(nodes, out) {
  for (const n of nodes) {
    if (n.isRepo) out.push(n.path);
    if (n.children) collectRepoPaths(n.children, out);
  }
}

function findNode(nodes, path) {
  for (const n of nodes) {
    if (n.path === path) return n;
    if (n.children) {
      const hit = findNode(n.children, path);
      if (hit) return hit;
    }
  }
  return null;
}

function setResult(text, isError) {
  const el = $('action-result');
  el.textContent = text || '';
  el.className = isError ? 'error' : 'ok';
}

// ---------- diff pane ----------

// Minimal syntax highlighters for the diff pane: comments, strings,
// preprocessor lines, keywords and numbers. Tokenizes the raw text and escapes
// each piece, so no HTML can sneak in through the diff content.
const HIGHLIGHT_LANGS = {
  cpp: {
    preproc: true,
    keywords: [
      'alignas', 'alignof', 'and', 'asm', 'auto', 'bool', 'break', 'case', 'catch',
      'char', 'class', 'const', 'constexpr', 'const_cast', 'continue', 'decltype',
      'default', 'delete', 'do', 'double', 'dynamic_cast', 'else', 'enum',
      'explicit', 'export', 'extern', 'false', 'float', 'for', 'friend', 'goto',
      'if', 'inline', 'int', 'long', 'mutable', 'namespace', 'new', 'noexcept',
      'not', 'nullptr', 'operator', 'or', 'override', 'private', 'protected',
      'public', 'register', 'return', 'short', 'signed', 'sizeof', 'static',
      'static_assert', 'static_cast', 'struct', 'switch', 'template', 'this',
      'throw', 'true', 'try', 'typedef', 'typeid', 'typename', 'union', 'unsigned',
      'using', 'virtual', 'void', 'volatile', 'while',
    ],
  },
  chai: {
    preproc: false,
    keywords: [
      'fun', 'def', 'var', 'auto', 'const', 'global', 'attr', 'if', 'else',
      'for', 'while', 'do', 'switch', 'case', 'default', 'break', 'continue',
      'try', 'catch', 'return', 'this', 'true', 'false', 'and', 'or', 'not',
    ],
  },
  glsl: {
    preproc: true,
    keywords: [
      'precision', 'highp', 'mediump', 'lowp', 'uniform', 'attribute', 'varying',
      'buffer', 'shared', 'layout', 'centroid', 'flat', 'smooth', 'noperspective',
      'patch', 'sample', 'subroutine', 'in', 'out', 'inout', 'void', 'bool',
      'int', 'uint', 'float', 'double', 'vec2', 'vec3', 'vec4', 'ivec2', 'ivec3',
      'ivec4', 'uvec2', 'uvec3', 'uvec4', 'bvec2', 'bvec3', 'bvec4', 'dvec2',
      'dvec3', 'dvec4', 'mat2', 'mat3', 'mat4', 'dmat2', 'dmat3', 'dmat4',
      'sampler1D', 'sampler2D', 'sampler3D', 'samplerCube', 'sampler2DShadow',
      'samplerCubeShadow', 'sampler2DArray', 'sampler1DShadow', 'image1D',
      'image2D', 'image3D', 'discard', 'struct', 'true', 'false', 'if', 'else',
      'for', 'while', 'do', 'switch', 'case', 'default', 'break', 'continue',
      'return', 'const',
    ],
  },
  json: {
    comment: null, // JSON has no comments
    key: true, // "name": strings followed by ':' are object keys
    preproc: false,
    keywords: ['true', 'false', 'null'],
  },
  cmake: {
    comment: '#[^\\n]*', // CMake comments run from # to end of line
    preproc: false,
    keywords: [
      'if', 'elseif', 'else', 'endif', 'foreach', 'endforeach', 'while',
      'endwhile', 'function', 'endfunction', 'macro', 'endmacro', 'break',
      'continue', 'return', 'set', 'unset', 'option', 'include', 'project',
    ],
  },
  python: {
    comment: '#[^\\n]*', // Python comments run from # to end of line
    triple: true, // """ and ''' strings can span lines
    preproc: false,
    keywords: [
      'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await',
      'break', 'case', 'class', 'continue', 'def', 'del', 'elif', 'else',
      'except', 'finally', 'for', 'from', 'global', 'if', 'import', 'in',
      'is', 'lambda', 'match', 'nonlocal', 'not', 'or', 'pass', 'raise',
      'return', 'try', 'while', 'with', 'yield',
    ],
  },
  sh: {
    comment: '#[^\\n]*', // shell comments run from # to end of line
    preproc: false,
    keywords: [
      'if', 'then', 'elif', 'else', 'fi', 'for', 'while', 'until', 'do',
      'done', 'case', 'esac', 'in', 'function', 'select', 'time', 'break',
      'continue', 'return', 'exit', 'local', 'export', 'readonly', 'set',
      'unset', 'shift', 'trap', 'eval', 'exec', 'source', 'alias', 'cd',
      'echo', 'printf', 'read', 'test', 'true', 'false',
    ],
  },
};
const TOKEN_RES = {}; // lang -> { re, classes }, built on first use
function tokenRe(lang) {
  if (!TOKEN_RES[lang]) {
    const spec = HIGHLIGHT_LANGS[lang];
    // a capture group that can never match keeps the group indices stable
    const preproc = spec.preproc ? '(^\\s*#\\s*\\w+)' : '((?!))';
    // comment style per language; the default is C-style // and /* */
    const comment = spec.comment === undefined
      ? '(\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/|\\/\\*[^\\n]*)' : spec.comment;
    const classes = []; // class per capture group, in group order
    let src = '';
    if (spec.key) { // JSON object key: a string directly followed by ':'
      src += '("(?:\\\\.|[^"\\\\])*")(?=\\s*:)';
      classes.push('tok-key');
    }
    if (comment) {
      src += `${src ? '|' : ''}(${comment})`;
      classes.push('tok-com');
    }
    if (spec.triple) { // triple-quoted strings (python): must match before plain strings
      src += '|("""[\\s\\S]*?"""|"""|\'\'\'[\\s\\S]*?\'\'\'|\'\'\')';
      classes.push('tok-str');
    }
    src += '|("(?:\\\\.|[^"\\\\])*"?|\'(?:\\\\.|[^\'\\\\])*\'?)'; // string / char literal
    classes.push('tok-str');
    src += `|${preproc}`;
    classes.push('tok-pre');
    src += `|\\b(${spec.keywords.join('|')})\\b`; // keyword
    classes.push('tok-kw');
    src += '|\\b(0[xX][0-9a-fA-F\']+|\\d[\\d\']*(?:\\.\\d+)?[fFuUlL]*)\\b'; // number
    classes.push('tok-num');
    // function call: an identifier directly followed by "(" (keywords are
    // matched first, so "if (" stays a keyword)
    src += '|([A-Za-z_]\\w*)(?=\\s*\\()';
    classes.push('tok-fn');
    src += '|\\b([A-Z][A-Z0-9_]{2,})\\b'; // SCREAMING_CASE constant / macro
    classes.push('tok-const');
    src += '|\\b([A-Z]\\w*|\\w+_t)\\b'; // Capitalized type or *_t typedef
    classes.push('tok-type');
    TOKEN_RES[lang] = { re: new RegExp(src, 'g'), classes };
  }
  return TOKEN_RES[lang];
}

// Highlights one diff line. state carries the block-comment state across
// lines, so a multi-line /* ... */ comment is colored on every line it spans.
function highlightCode(lang, text, state) {
  if (!lang) return esc(text);
  const { re, classes } = tokenRe(lang);
  let out = '';
  let rest = text;
  if (state && state.inStr) {
    // still inside a triple-quoted string from a previous line: everything up
    // to the closing delimiter is string, the rest is tokenized normally
    const end = rest.indexOf(state.inStr);
    if (end === -1) return `<span class="tok-str">${esc(rest)}</span>`;
    out += `<span class="tok-str">${esc(rest.slice(0, end + 3))}</span>`;
    rest = rest.slice(end + 3);
    state.inStr = null;
  }
  if (state && state.inBlock) {
    // still inside a block comment from a previous line: everything up to the
    // closing */ is comment, the rest is tokenized normally
    const end = rest.indexOf('*/');
    if (end === -1) return `<span class="tok-com">${esc(rest)}</span>`;
    out += `<span class="tok-com">${esc(rest.slice(0, end + 2))}</span>`;
    rest = rest.slice(end + 2);
    state.inBlock = false;
  }
  re.lastIndex = 0;
  let last = 0;
  let m;
  while ((m = re.exec(rest))) {
    out += esc(rest.slice(last, m.index));
    // the first defined capture group decides the class
    let gi = 1;
    while (gi < m.length && m[gi] === undefined) gi++;
    const cls = classes[gi - 1] || 'tok-type';
    if (state && cls === 'tok-com' && m[0].startsWith('/*') && !m[0].includes('*/')) {
      // block comment that does not close on this line: the rest of the line
      // is comment and the following lines stay inside the comment
      state.inBlock = true;
    }
    if (state && cls === 'tok-str' && (m[0] === '"""' || m[0] === "'''")) {
      // triple-quote opener that does not close on this line: the rest of the
      // line and the following lines stay inside the string until the same
      // delimiter closes it
      state.inStr = m[0];
      out += `<span class="tok-str">${esc(rest.slice(m.index))}</span>`;
      return out;
    }
    out += `<span class="${cls}">${esc(m[0])}</span>`;
    last = m.index + m[0].length;
    if (re.lastIndex === m.index) re.lastIndex++;
  }
  return out + esc(rest.slice(last));
}

// Which highlighter a diffed file gets, by extension; null stays plain.
function langForPath(p) {
  if (/\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx|inl|ipp|tpp)$/i.test(p)) return 'cpp';
  if (/\.chai$/i.test(p)) return 'chai';
  if (/\.(?:vert|frag|geom|comp|tesc|tese|glsl|vs|fs)$/i.test(p)) return 'glsl';
  if (/\.json$/i.test(p)) return 'json';
  if (/(?:^|\/)CMakeLists\.txt$/i.test(p) || /\.cmake$/i.test(p)) return 'cmake';
  if (/\.(?:py|pyw|pyi)$/i.test(p)) return 'python';
  if (/\.(?:sh|bash)$/i.test(p) || /(?:^|\/)\.bashrc$/i.test(p) || /(?:^|\/)\.bash_profile$/i.test(p)
    || /(?:^|\/)\.profile$/i.test(p) || /(?:^|\/)\.zshrc$/i.test(p)) return 'sh';
  return null;
}

function setDiff(header, text) {
  $('diff-header').textContent = header;
  const out = $('diff-output');
  const outTop = out.scrollTop;
  const outLeft = out.scrollLeft;
  const lines = String(text).split('\n');
  const hlState = { inBlock: false }; // block-comment state carried across lines
  let oldNo = 0;
  let newNo = 0;
  let lang = null; // set from the +++ b/<path> header of each file in the diff
  out.innerHTML = lines.map((l) => {
    let cls = '';
    let sign = '';
    let code = l;
    let oldTxt = '';
    let newTxt = '';
    if (l.startsWith('@@')) {
      const m = l.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (m) { oldNo = parseInt(m[1], 10); newNo = parseInt(m[2], 10); }
      cls = 'dl-hunk';
      code = '';
    } else if (l.startsWith('diff --git') || l.startsWith('---') || l.startsWith('index ')) {
      cls = 'dl-file';
      code = '';
      if (l.startsWith('diff --git')) hlState.inBlock = false; // comments don't span files
    } else if (l.startsWith('+++')) {
      cls = 'dl-file';
      // "+++ b/src/foo.cpp" names the file: its extension picks the highlighter
      const p = l.slice(4);
      lang = langForPath(p);
      code = '';
    } else if (l.startsWith('\\')) {
      cls = 'dl-file';
      code = '';
    } else if (l.startsWith('+')) {
      cls = 'dl-add';
      sign = '+';
      code = l.slice(1);
      newTxt = newNo++;
    } else if (l.startsWith('-')) {
      cls = 'dl-del';
      sign = '-';
      code = l.slice(1);
      oldTxt = oldNo++;
    } else {
      oldTxt = oldNo++;
      newTxt = newNo++;
    }
    const gutter = `<span class="diff-gutter"><span class="diff-no">${oldTxt}</span><span class="diff-no">${newTxt}</span></span>`;
    const body = cls === 'dl-hunk' || cls === 'dl-file'
      ? esc(l)
      : (lang ? highlightCode(lang, code, hlState) : esc(code));
    // every row gets the sign cell (empty on unchanged lines) so the code of
    // added/removed lines aligns with the code of context lines
    const signSpan = `<span class="diff-sign">${sign}</span>`;
    return `<div class="diff-row ${cls}">${gutter}${signSpan}<span class="diff-code">${body || ' '}</span></div>`;
  }).join('');
  // Width fallback for the skipped rows (see maxTextWidth): gutter (two 4ch
  // line numbers + 10px padding + 10px margin + 1px border) plus the sign
  // cell plus the widest line, plus the output's 12px right padding.
  const gutterW = maxTextWidth(['00000000'], out.querySelector('.diff-no')) + 21
    + maxTextWidth(['+'], out.querySelector('.diff-sign'));
  out.style.setProperty('--diff-row-w',
    `${Math.ceil(maxTextWidth(lines, out.querySelector('.diff-code')) + gutterW) + 14}px`);
  renderDiffRuler(lines);
  out.scrollTop = outTop;
  out.scrollLeft = outLeft;
}

function clearDiff(header) {
  $('diff-header').textContent = header;
  $('diff-output').textContent = '';
  $('diff-ruler').hidden = true;
}

// Overview ruler beside the scrollbar: when the whole file is shown, one tick
// per added/removed line, at the vertical position of its row (rows have a
// fixed height, so the fraction of the line count is exact).
function renderDiffRuler(lines) {
  const ruler = $('diff-ruler');
  ruler.innerHTML = '';
  if (!state.diffFull) { ruler.hidden = true; return; }
  const marks = [];
  lines.forEach((l, i) => {
    if (l.startsWith('+')) marks.push({ i, cls: 'add' });
    else if (l.startsWith('-')) marks.push({ i, cls: 'del' });
  });
  if (!marks.length) { ruler.hidden = true; return; }
  const denom = Math.max(lines.length - 1, 1);
  // The CSP (style-src 'self', no 'unsafe-inline') drops style attributes
  // written through innerHTML, so the position goes through CSSOM instead.
  for (const m of marks) {
    const el = document.createElement('div');
    el.className = `diff-ruler-mark ${m.cls}`;
    el.style.top = `${(m.i / denom) * 100}%`;
    ruler.appendChild(el);
  }
  ruler.hidden = false;
}

// Clicking or dragging the ruler scrolls the diff like a fast scrollbar: the
// clicked position maps to the same fraction of the scrollable content, so a
// tick under the cursor ends up at that same height in the pane.
function wireDiffRuler() {
  const ruler = $('diff-ruler');
  const out = $('diff-output');
  let dragging = false;
  const jump = (ev) => {
    const r = ruler.getBoundingClientRect();
    if (!r.height) return;
    const f = Math.min(Math.max((ev.clientY - r.top) / r.height, 0), 1);
    out.scrollTop = f * (out.scrollHeight - out.clientHeight);
  };
  ruler.addEventListener('mousedown', (ev) => { dragging = true; jump(ev); ev.preventDefault(); });
  window.addEventListener('mousemove', (ev) => { if (dragging) jump(ev); });
  window.addEventListener('mouseup', () => { dragging = false; });
}

// Diff of the selected change files. Staged files diff against HEAD (--cached),
// the rest against the index; untracked files show a note (git diff skips them).
async function showChangesDiff() {
  if (!state.selected) return;
  const keys = [...state.selection];
  if (!keys.length) {
    clearDiff('Select one or more files to see their diff.');
    return;
  }
  state.selectedCommit = null;
  state.selectedCommits.clear();
  state.logAnchor = null;
  highlightLogSelection();

  const staged = [];
  const unstaged = [];
  const untracked = new Set((state.lastStatus && state.lastStatus.untracked) || []);
  // staged:<file> is the selection key; whether the file is actually staged
  // yet comes from the last status (a just-clicked file is staged right after).
  const stagedFiles = new Set(((state.lastStatus && state.lastStatus.staged) || []).map((x) => x.file));
  for (const k of keys) {
    const file = k.slice(k.indexOf(':') + 1);
    if (k.startsWith('untracked:')) { untracked.add(file); unstaged.push(file); }
    else if (stagedFiles.has(file)) staged.push(file);
    else unstaged.push(file);
  }

  const parts = [];
  if (staged.length) {
    const r = await api.diff(state.selected, staged, true, state.diffFull);
    parts.push(r.error ? `error: ${r.error}` : r.text);
  }
  if (unstaged.length) {
    const r = await api.diff(state.selected, unstaged, false, state.diffFull);
    if (r.error) parts.push(`error: ${r.error}`);
    else {
      parts.push(r.text);
      for (const f of unstaged) {
        if (untracked.has(f) && !r.text.includes(f)) {
          parts.push(`(untracked file, not yet added: ${f})`);
        }
      }
    }
  }
  setDiff(`${keys.length} file(s) selected`, parts.filter((p) => p && p.trim()).join('\n')
    || '(no diff for selection)');
}

// Diff introduced by one commit, limited to the selected file when one is picked.
async function showCommitDiff(c) {
  const paths = state.selectedFile ? [state.selectedFile] : [];
  const scope = state.selectedFile ? ` (${state.selectedFile})` : '';
  setDiff(`${c.hash} ${c.subject}${scope}`, 'Loading…');
  const r = await api.commitDiff(state.selected, c.hash, paths, state.diffFull);
  setDiff(`${c.hash} ${c.subject}${scope}`, r.error ? `error: ${r.error}` : (r.text || '(empty commit)'));
}

// A file picked in the repository tree: its history in the top half of the
// history pane, its working-tree diff in the bottom half.
async function selectFile(repoPath, relPath) {
  // The file list can be opened without the repo being selected (the repo
  // icon toggles it); picking a file there selects that repo first.
  if (state.selected !== repoPath) await selectRepo(repoPath);
  state.selectedFile = relPath;
  state.selectedCommit = null;
  state.selectedCommits.clear();
  state.logAnchor = null;
  state.behindBranch = null; // a file pick always shows the file's own history
  state.logError = null;
  applySelectionHighlight();
  updateSelToolbar();
  renderTree();
  $('history-pane').querySelector('.pane-header').textContent = `History — ${relPath}`;
  setDiff(`${relPath}`, 'Loading…');
  const res = await api.log(repoPath, [relPath]);
  state.log = (res && res.entries) || [];
  state.logTruncated = !!(res && res.truncated);
  state.logTotal = res ? res.total : null;
  highlightLogSelection();
  renderLog();
  await showFileContent();
}

// Whole-file view: a file picked in the tree shows its full content (with
// syntax highlighting) instead of a working-tree diff.
async function showFileContent() {
  if (!state.selected || !state.selectedFile) return;
  const r = await api.readFile(state.selected, state.selectedFile);
  if (r.error) { setDiff(state.selectedFile, `error: ${r.error}`); return; }
  if (r.binary) { setDiff(state.selectedFile, '(binary file, not shown)'); return; }
  setFileContent(state.selectedFile, r.text || '', langForPath(state.selectedFile));
}

function setFileContent(header, text, lang) {
  $('diff-header').textContent = header;
  const out = $('diff-output');
  const outTop = out.scrollTop;
  const outLeft = out.scrollLeft;
  const lines = String(text).split('\n');
  const hlState = { inBlock: false };
  out.innerHTML = lines.map((l, i) => {
    const body = lang ? highlightCode(lang, l, hlState) : esc(l);
    const gutter = `<span class="diff-gutter"><span class="diff-no">${i + 1}</span></span>`;
    return `<div class="diff-row">${gutter}<span class="diff-sign"></span><span class="diff-code">${body || ' '}</span></div>`;
  }).join('');
  const gutterW = maxTextWidth(['00000000'], out.querySelector('.diff-no')) + 21;
  out.style.setProperty('--diff-row-w',
    `${Math.ceil(maxTextWidth(lines, out.querySelector('.diff-code')) + gutterW) + 14}px`);
  $('diff-ruler').hidden = true;
  out.scrollTop = outTop;
  out.scrollLeft = outLeft;
}

// ---------- file trees ----------

function buildFileTree(paths) {
  // Prototype-less dirs: a real file or folder named "constructor" or
  // "__proto__" would otherwise resolve to an Object.prototype member and
  // crash the build (node.files undefined).
  const root = { dirs: Object.create(null), files: [] };
  for (const p of paths) {
    if (typeof p !== 'string' || !p) continue;
    const parts = p.split('/');
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      let child = node.dirs[parts[i]];
      if (!child || typeof child !== 'object') {
        child = node.dirs[parts[i]] = { dirs: Object.create(null), files: [] };
      }
      node = child;
    }
    node.files.push(parts[parts.length - 1]);
  }
  return root;
}

function renderFileTree(container, node, repoPath, prefix, depth) {
  const dirNames = Object.keys(node.dirs).sort();
  for (const dir of dirNames) {
    const key = `${repoPath}::${prefix}${dir}`;
    const row = document.createElement('div');
    row.className = 'tree-row';
    row.dataset.dir = `${repoPath}/${prefix}${dir}`;
    row.style.paddingLeft = `${8 + depth * 14}px`;
    const isOpen = state.expanded.has(key);
    row.innerHTML = `<span class="tree-caret ${isOpen ? 'expanded' : ''}">▶</span>
      <span class="repo-name" style="font-weight:500">${esc(dir)}</span>`;
    row.addEventListener('click', () => {
      if (state.expanded.has(key)) state.expanded.delete(key); else state.expanded.add(key);
      renderTree();
    });
    container.appendChild(row);
    if (isOpen) {
      const sub = document.createElement('div');
      container.appendChild(sub);
      renderFileTree(sub, node.dirs[dir], repoPath, `${prefix}${dir}/`, depth + 1);
    }
  }
  for (const file of node.files) {
    const relPath = `${prefix}${file}`;
    const row = document.createElement('div');
    row.className = 'tree-row';
    row.dataset.file = relPath;
    if (state.selectedFile === relPath) row.classList.add('selected');
    row.style.paddingLeft = `${8 + depth * 14 + 12}px`;
    row.innerHTML = `<span>${esc(file)}</span>`;
    row.addEventListener('click', () => {
      // Same manual double-click detection as the repo rows: the single click
      // re-renders the tree, so a browser dblclick event would never arrive.
      const now = Date.now();
      const last = state.lastFileClick;
      state.lastFileClick = { repoPath, relPath, time: now };
      if (last && last.repoPath === repoPath && last.relPath === relPath && now - last.time < 500) {
        state.lastFileClick = null;
        openInEditor(repoPath, relPath);
        return;
      }
      selectFile(repoPath, relPath);
    });
    container.appendChild(row);
  }
}

// ---------- repo tree ----------

// Widest text width of a list of strings, measured with canvas measureText in
// the font of probeEl. The rebuilds below use it to size the width fallback of
// the content-visibility row estimates (see styles.css): offscreen rows are
// skipped right after a rebuild, so without a real-width fallback the widest
// row drops out of scrollWidth and the restored horizontal scroll clamps to 0.
const textMeasureCtx = document.createElement('canvas').getContext('2d');
function maxTextWidth(texts, probeEl) {
  if (probeEl) {
    const cs = getComputedStyle(probeEl);
    textMeasureCtx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
  }
  let w = 0;
  for (const t of texts) {
    if (!t) continue;
    const tw = textMeasureCtx.measureText(String(t).replace(/\t/g, '    ')).width;
    if (tw > w) w = tw;
  }
  return w;
}

// Rebuilding a list with innerHTML='' resets its scroll position, which made
// the scrollbars jump on every 5-second auto-refresh. Save and restore around
// the rebuild.
function preserveScroll(el, rebuild) {
  const top = el.scrollTop;
  const left = el.scrollLeft;
  rebuild();
  el.scrollTop = top;
  el.scrollLeft = left;
}

function renderTree() {
  preserveScroll($('tree'), () => {
    const container = $('tree');
    container.innerHTML = '';
    renderTreeNodes(container, state.tree, 0);
    // Width fallback for the skipped rows (see maxTextWidth): indent plus the
    // widest name, plus ~90px for caret, icon, badge and padding.
    const nameProbe = container.querySelector('.repo-name');
    let widest = 0;
    for (const r of container.querySelectorAll('.tree-row')) {
      const nameEl = r.querySelector('.repo-name') || r.querySelector('.tree-icon + span');
      const indent = parseFloat(r.style.paddingLeft) || 0;
      widest = Math.max(widest, indent + maxTextWidth([nameEl ? nameEl.textContent : ''], nameProbe) + 90);
    }
    container.style.setProperty('--tree-row-w', `${Math.ceil(widest)}px`);
  });
}

function renderTreeNodes(container, nodes, depth) {
  for (const node of nodes) {
    const row = document.createElement('div');
    row.className = 'tree-row';
    row.dataset.dir = node.path; // every node here is a directory
    if (node.path === state.selected) row.classList.add('selected');
    row.style.paddingLeft = `${8 + depth * 14}px`;

    const st = state.statuses[node.path];
    const hasChildren = node.isRepo && node.children && node.children.length > 0;
    const isOpen = state.expanded.has(node.path);

    let badge = '';
    if (node.isRepo && st) {
      if (st.dirty > 0) {
        badge = `<span class="dirty-badge">${st.dirty}</span>`;
      } else if (!st.error) {
        badge = `<span class="clean-badge" title="clean"></span>`;
      }
      if (st.ahead || st.behind) {
        const parts = [];
        if (st.ahead) parts.push(`↑${st.ahead}`);
        if (st.behind) parts.push(`↓${st.behind}`);
        badge += `<span class="ahead-behind">${parts.join(' ')}</span>`;
      }
    }

    row.innerHTML = `
      ${node.isRepo && hasChildren
        ? `<span class="tree-caret ${isOpen ? 'expanded' : ''}" data-caret="${esc(node.path)}">▶</span>`
        : '<span class="tree-caret"></span>'}
      <span class="tree-icon ${node.isRepo ? 'repo-icon' : 'folder-icon'}" ${node.isRepo ? 'title="Click to show or hide the file list"' : ''}>${node.isRepo ? '⌂' : '▸'}</span>
      <span class="${node.isRepo ? 'repo-name' : 'root-name'}" title="${esc(node.path)}">${esc(node.name)}</span>
      ${badge}`;

    row.addEventListener('click', (ev) => {
      const onCaret = node.isRepo && hasChildren && ev.target.dataset && ev.target.dataset.caret !== undefined;
      if (onCaret) {
        // Single click on the caret: expand/collapse the nested repos only.
        state.lastRepoClick = null;
        if (state.expanded.has(node.path)) state.expanded.delete(node.path); else state.expanded.add(node.path);
        renderTree();
        return;
      }
      // A click on the repo icon toggles the fold-out file listing. This is
      // the reliable way to open it: the double-click below is timing based
      // and misses when a refresh re-renders the tree between the two clicks.
      if (node.isRepo && ev.target.classList && ev.target.classList.contains('tree-icon')) {
        state.lastRepoClick = null;
        toggleRepoFiles(node.path);
        return;
      }
      if (node.isRepo) {
        // A single click selects the repo. A double-click (detected manually:
        // the browser dblclick event is unreliable because the first click
        // selects the repo, which re-renders the tree and replaces the row)
        // additionally flips the file listing. The second click still lands
        // on the freshly rendered row, so only state carries across.
        const now = Date.now();
        const last = state.lastRepoClick;
        state.lastRepoClick = { path: node.path, time: now };
        if (last && last.path === node.path && now - last.time < 500) {
          state.lastRepoClick = null;
          toggleRepoFiles(node.path);
          return;
        }
        selectRepo(node.path);
      } else {
        // non-repo root (a plain folder added as a root): selectable like a
        // repo row, so clicking it is never a dead click. Its children, if
        // any, are always shown.
        state.lastRepoClick = null;
        selectRepo(node.path);
      }
    });

    container.appendChild(row);

    if (node.isRepo && hasChildren && isOpen) {
      const sub = document.createElement('div');
      container.appendChild(sub);
      renderTreeNodes(sub, node.children, depth + 1);
    }

    if (node.isRepo && state.expanded.has(`files:${node.path}`) && state.fileTrees[node.path]) {
      const filesBox = document.createElement('div');
      container.appendChild(filesBox);
      renderFileTree(filesBox, state.fileTrees[node.path], node.path, '', depth + 1);
    }

    // expand non-repo roots' children by default
    if (!node.isRepo && node.children && node.children.length && !state.expanded.has(`hidden:${node.path}`)) {
      const sub = document.createElement('div');
      container.appendChild(sub);
      renderTreeNodes(sub, node.children, depth + 1);
    }
  }
}

// Toggle the fold-out file listing of a repo row (repo icon click or the
// double-click on the row). Render the expansion at once so the affordance
// responds immediately, then fill in the file tree when git returns it.
async function toggleRepoFiles(repoPath) {
  const key = `files:${repoPath}`;
  if (state.expanded.has(key)) {
    state.expanded.delete(key);
    renderTree();
    return;
  }
  state.expanded.add(key);
  if (!state.fileTrees[repoPath]) {
    renderTree();
    await loadFileTree(repoPath);
  }
  renderTree();
}

async function loadFileTree(repoPath) {
  const paths = await api.files(repoPath);
  state.fileTrees[repoPath] = buildFileTree(Array.isArray(paths) ? paths : []);
}

// ---------- selection / status ----------

function highlightLogSelection() {
  for (const el of document.querySelectorAll('.log-row')) {
    el.classList.toggle('selected', state.selectedCommits.has(el.dataset.hash));
  }
}

// The selected commits, oldest first: git cherry-pick applies them in
// argument order, and state.log is newest first.
function orderedLogSelection() {
  const order = new Map((state.log || []).map((c, i) => [c.hash, i]));
  const arr = [...state.selectedCommits].filter((h) => order.has(h));
  arr.sort((a, b) => order.get(b) - order.get(a));
  return arr;
}

// Keep selection sticky across a refresh: a key that vanished (e.g. the file
// moved from unstaged to staged after staging) is remapped to its new section.
function reconcileSelection(validKeys) {
  const valid = new Set(validKeys);
  const byFile = new Map();
  for (const k of validKeys) byFile.set(k.slice(k.indexOf(':') + 1), k);
  const next = new Set();
  for (const k of state.selection) {
    if (valid.has(k)) { next.add(k); continue; }
    const file = k.slice(k.indexOf(':') + 1);
    if (byFile.has(file)) next.add(byFile.get(file));
  }
  state.selection = next;
  // The anchor must stay a live row key too: staging a file changes its kind
  // prefix (untracked:x -> staged:x), and a stale anchor would silently turn
  // the next shift-click into a plain click.
  if (state.anchor && !valid.has(state.anchor)) {
    const file = state.anchor.slice(state.anchor.indexOf(':') + 1);
    state.anchor = byFile.get(file) || null;
  }
  // keep the arrow-key cursor on the same file when its kind prefix changes
  if (state.changeCursor && !valid.has(state.changeCursor)) {
    const file = state.changeCursor.slice(state.changeCursor.indexOf(':') + 1);
    state.changeCursor = byFile.get(file) || null;
  }
}

function applySelectionHighlight() {
  for (const el of document.querySelectorAll('.change-row')) {
    el.classList.toggle('selected', state.selection.has(el.dataset.key));
  }
}

function updateSelToolbar() {
  const n = state.selection.size;
  $('selection-info').textContent = n ? `${n} staged` : '';
}

// The selection IS the staged set: selecting a file stages it, deselecting
// unstages it. Conflicted files never take part (they need manual resolution).
async function syncStaging(prev) {
  if (!state.selected) return;
  const s = state.lastStatus;
  if (!s || s.error) return;
  const conflicted = new Set((s.conflicts || []).map((c) => c.file));
  const staged = new Set((s.staged || []).map((x) => x.file));
  const filesOf = (set) => [...set]
    .map((k) => k.slice(k.indexOf(':') + 1))
    .filter((f) => !conflicted.has(f));
  const prevFiles = filesOf(prev);
  const nextFiles = filesOf(state.selection);
  const nextSet = new Set(nextFiles);
  const toStage = nextFiles.filter((f) => !staged.has(f));
  // While a merge is in progress the staged files belong to the merge (the
  // merged changes live in the index): unstaging any of them would destroy
  // the merge, so deselection does not unstage until it is concluded.
  const toUnstage = s.merging ? [] : prevFiles.filter((f) => !nextSet.has(f) && staged.has(f));
  if (toStage.length) await api.stage(state.selected, toStage);
  if (toUnstage.length) await api.unstage(state.selected, toUnstage);
  if (toStage.length || toUnstage.length) {
    await Promise.all([refreshStatus(), refreshCounts()]);
  }
}

async function onChangeRowClick(key, ev) {
  if (state.selectedFile || state.behindBranch) {
    // a change click takes over from a tree-file selection or the behind view:
    // back to repo-wide history
    state.selectedFile = null;
    state.behindBranch = null;
    state.logError = null;
    renderTree();
    $('history-pane').querySelector('.pane-header').textContent = 'History';
    refreshLog();
  }
  const prev = new Set(state.selection);
  if (ev.shiftKey && state.anchor && state.rowOrder.includes(state.anchor)) {
    const a = state.rowOrder.indexOf(state.anchor);
    const b = state.rowOrder.indexOf(key);
    const [lo, hi] = a < b ? [a, b] : [b, a];
    if (ev.metaKey || ev.ctrlKey) {
      // shift+cmd: add the range between the two clicked rows to the selection
      for (let i = lo; i <= hi; i++) state.selection.add(state.rowOrder[i]);
    } else {
      // plain shift: the range between the two clicked rows becomes the selection
      state.selection = new Set();
      for (let i = lo; i <= hi; i++) state.selection.add(state.rowOrder[i]);
    }
  } else if (ev.metaKey || ev.ctrlKey) {
    if (state.selection.has(key)) state.selection.delete(key); else state.selection.add(key);
  } else {
    state.selection = state.selection.has(key) && state.selection.size === 1
      ? new Set() : new Set([key]);
  }
  state.anchor = key;
  state.changeCursor = key;
  applySelectionHighlight();
  updateSelToolbar();
  showChangesDiff();
  await syncStaging(prev);
}

// Arrow-key navigation, scoped to the focused panel: in the changes list
// Up/Down moves the selection one row (shift extends the range like
// shift+click; the selection is the staged set, so moving it stages and
// unstages as it goes), in the repository tree Up/Down moves the repo
// selection. Other panels and unfocused states leave the arrows alone.
document.addEventListener('keydown', (e) => {
  const selectAll = e.key.toLowerCase() === 'a' && (e.metaKey || e.ctrlKey);
  if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown' && !selectAll) return;
  const t = e.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) return;
  const el = document.activeElement;
  const inStatus = !!(el && el.closest && el.closest('#status-pane'));
  const inTree = !!(el && el.closest && el.closest('#tree-pane'));
  if (inStatus) {
    if (!state.selected || !state.rowOrder.length) return;
    e.preventDefault();
    if (selectAll) selectAllChanges(); else navigateChanges(e);
  } else if (inTree) {
    e.preventDefault();
    navigateRepos(e);
  }
});

// Cmd/Ctrl+A in the changes panel selects every stageable change at once.
// Conflicted rows stay out: they cannot be staged until they are resolved.
function selectAllChanges() {
  const prev = new Set(state.selection);
  state.selection = new Set(state.rowOrder.filter((k) => !k.startsWith('conflicts:')));
  if (!state.selection.size) return;
  state.anchor = null;
  state.changeCursor = null;
  applySelectionHighlight();
  updateSelToolbar();
  showChangesDiff();
  syncStaging(prev);
}

function navigateChanges(e) {
  const order = state.rowOrder;
  // The cursor is the row the next arrow moves from; it follows the anchor
  // when that is a live row, otherwise navigation starts at an end of the list.
  let cursor = order.includes(state.changeCursor) ? order.indexOf(state.changeCursor)
    : order.includes(state.anchor) ? order.indexOf(state.anchor)
    : null;
  if (cursor === null) cursor = e.key === 'ArrowDown' ? -1 : order.length;
  const next = e.key === 'ArrowDown' ? cursor + 1 : cursor - 1;
  if (next < 0 || next >= order.length) return; // stay at the ends
  const key = order[next];
  if (state.selectedFile || state.behindBranch) {
    // arrow navigation takes over from a tree-file selection or the behind
    // view: back to repo-wide history, same as clicking a change row
    state.selectedFile = null;
    state.behindBranch = null;
    state.logError = null;
    renderTree();
    $('history-pane').querySelector('.pane-header').textContent = 'History';
    refreshLog();
  }
  const prev = new Set(state.selection);
  if (e.shiftKey && state.anchor && order.includes(state.anchor)) {
    // extend from the fixed anchor to the new cursor row, like shift+click
    const a = order.indexOf(state.anchor);
    const [lo, hi] = a < next ? [a, next] : [next, a];
    if (e.metaKey || e.ctrlKey) {
      for (let i = lo; i <= hi; i++) state.selection.add(order[i]);
    } else {
      state.selection = new Set();
      for (let i = lo; i <= hi; i++) state.selection.add(order[i]);
    }
  } else {
    state.selection = new Set([key]);
    state.anchor = key;
  }
  state.changeCursor = key;
  applySelectionHighlight();
  updateSelToolbar();
  showChangesDiff();
  syncStaging(prev);
  const row = document.querySelector(`#changes-list .change-row[data-key="${CSS.escape(key)}"]`);
  if (row) row.scrollIntoView({ block: 'nearest' });
}

// Up/Down in the repository tree moves the repo selection through the repos
// in display order.
function navigateRepos(e) {
  const rows = [...document.querySelectorAll('#tree .repo-name')];
  if (!rows.length) return;
  const paths = rows.map((r) => r.title);
  let idx = paths.indexOf(state.selected);
  if (idx === -1) idx = e.key === 'ArrowDown' ? -1 : paths.length;
  const next = e.key === 'ArrowDown' ? idx + 1 : idx - 1;
  if (next < 0 || next >= paths.length) return; // stay at the ends
  selectRepo(paths[next]);
  rows[next].scrollIntoView({ block: 'nearest' });
}

async function refreshStatus() {
  if (!state.selected) return;
  const s = await api.status(state.selected);
  state.lastStatus = s;
  const list = $('changes-list');
  const listTop = list.scrollTop;
  const listLeft = list.scrollLeft;
  list.innerHTML = '';
  state.rowOrder = [];

  if (s.error) {
    list.innerHTML = `<div class="pane-empty">${esc(s.error)}</div>`;
    $('repo-branch').textContent = '';
    reconcileSelection([]);
    updateSelToolbar();
    list.scrollTop = listTop;
    list.scrollLeft = listLeft;
    return;
  }

  const ab = [];
  if (s.ahead) ab.push(`↑${s.ahead}`);
  if (s.behind) ab.push(`↓${s.behind}`);
  $('repo-branch').textContent =
    `${s.branch || 'detached'}${s.upstream ? ' → ' + s.upstream : ''}${ab.length ? '  ' + ab.join(' ') : ''}`;

  // One flat list of the selected repo's changed files: staged and unstaged
  // merged, conflicts and untracked included with their markers. Sorted by
  // path so nothing jumps around when staging or unstaging; the selection IS
  // the staged set, the list itself never changes on select/unselect.
  const items = new Map();
  for (const item of s.staged) {
    items.set(item.file, { file: item.file, orig: item.orig, status: item.status, kind: 'staged' });
  }
  for (const item of s.unstaged) {
    if (!items.has(item.file)) items.set(item.file, { file: item.file, status: item.status, kind: 'unstaged' });
  }
  for (const item of s.untracked) {
    if (!items.has(item.file)) items.set(item.file, { file: item.file, status: 'untracked', kind: 'untracked' });
  }
  for (const item of s.conflicts) {
    if (!items.has(item.file)) items.set(item.file, { file: item.file, status: item.status, kind: 'conflicts' });
  }
  const flat = [...items.values()].sort((a, b) => a.file.localeCompare(b.file));

  let total = 0;
  for (const item of flat) {
    const key = item.kind;
    const selKey = `${key}:${item.file}`;
    state.rowOrder.push(selKey);
    total++;
    const row = document.createElement('div');
    row.className = 'change-row';
    row.dataset.key = selKey;
    if (state.selection.has(selKey)) row.classList.add('selected');
    if (key === 'conflicts') {
      row.innerHTML = `
        <span class="conflict-mark" title="Unresolved merge conflict (${esc(item.status)})">!</span>
        <span class="path conflicted" title="${esc(item.file)} — unresolved merge conflict">${esc(item.file)}</span>
        <button class="resolve-btn" title="Resolve the conflict in your editor first, then click to stage the file">Mark resolved</button>`;
      row.querySelector('.resolve-btn').addEventListener('click', async (ev) => {
        ev.stopPropagation();
        await api.stage(state.selected, [item.file]);
        await Promise.all([refreshStatus(), refreshCounts()]);
      });
    } else {
      const letter = key === 'untracked' ? 'untracked' : item.status;
      row.innerHTML = `
        <span class="status-letter sl-${esc(letter)}">${esc(letter[0].toUpperCase())}</span>
        <span class="path" title="${esc(item.file)}">${esc(item.file)}</span>`;
    }
    row.addEventListener('click', (ev) => onChangeRowClick(selKey, ev));
    row.addEventListener('dblclick', () => openInEditor(state.selected, item.file));
    list.appendChild(row);
  }

  if (!total) {
    list.innerHTML = '<div class="pane-empty">No changes. Working tree clean.</div>';
  }
  reconcileSelection(state.rowOrder);
  // The selection mirrors the staged set: pre-staged files (e.g. staged in a
  // previous session or before a repo switch) show as selected.
  if (!state.selection.size) {
    for (const f of s.staged) state.selection.add(`staged:${f.file}`);
  }
  applySelectionHighlight();
  updateSelToolbar();
  // Auto-refresh must not steal the diff pane back from a picked commit or
  // tree file; clicking a change row hands it back to the changes diff.
  // The behind view owns the diff pane too: it shows the branch diff there.
  if (state.selection.size && !state.selectedCommit && !state.selectedFile && !state.behindBranch) await showChangesDiff();
  // during a merge a commit completes the merge even with an empty index
  $('btn-commit').disabled = !s.staged.length && !s.merging;
  // Width fallback for the skipped rows (see maxTextWidth): status letter,
  // gap, padding, and room for the resolve button on conflict rows.
  const conflicts = flat.some((i) => i.kind === 'conflicts');
  list.style.setProperty('--change-row-w',
    `${Math.ceil(maxTextWidth(flat.map((i) => i.file), list.querySelector('.path')) + 14 + 8 + 24 + (conflicts ? 110 : 0)) + 8}px`);
  list.scrollTop = listTop;
  list.scrollLeft = listLeft;
}

async function refreshLog() {
  if (!state.selected) return;
  if (state.behindBranch) return; // the behind view owns the list; applyHistoryMode fills it
  // File-scoped history: keep refreshing the selected file's log so the view
  // stays fresh without falling back to the repo-wide history.
  const paths = state.selectedFile ? [state.selectedFile] : [];
  const [res, unp] = await Promise.all([api.log(state.selected, paths), api.unpushed(state.selected)]);
  state.unpushed = new Set(unp || []);
  state.log = (res && res.entries) || [];
  state.logTruncated = !!(res && res.truncated);
  state.logTotal = res ? res.total : null;
  // Repo-wide history is cached per repo so the next selection can render
  // it instantly; file-scoped and behind views are not cached.
  if (!paths.length) {
    state.logCache.set(state.selected, {
      entries: state.log, truncated: state.logTruncated, total: state.logTotal,
      sig: state.log.map((c) => c.hash).join(','),
    });
  }
  // A picked commit stays picked across auto-refreshes while it is still in
  // the log; clearing it here would reset the highlight and let the diff
  // pane fall back to the changes view every 5 seconds.
  if (state.selectedCommit && !state.log.some((c) => c.hash === state.selectedCommit)) {
    state.selectedCommit = null;
  }
  for (const h of state.selectedCommits) {
    if (!state.log.some((c) => c.hash === h)) state.selectedCommits.delete(h);
  }
  if (!state.selectedCommits.size && state.selectedCommit) state.selectedCommits.add(state.selectedCommit);
  // The log is uncapped and can be thousands of rows: when nothing changed,
  // skip the rebuild so the 5-second refresh stays cheap (large logs only —
  // small ones keep re-rendering so their relative dates stay fresh). The
  // unpushed set is part of the signature: a push does not change the commits
  // but must still clear the orange arrows.
  const sig = state.log.map((c) => c.hash).join(',')
    + '|' + [...state.unpushed].sort().join(',');
  if (sig === state.logSig && state.log.length > 300) return;
  renderLog();
}

let renderLogGeneration = 0; // invalidates in-flight chunked renders

function renderLog() {
  const gen = ++renderLogGeneration;
  state.logSig = state.log.map((c) => c.hash).join(',')
    + '|' + [...state.unpushed].sort().join(',');
  const list = $('log-list');
  const listTop = list.scrollTop;
  const listLeft = list.scrollLeft;
  list.innerHTML = '';
  if (!state.log.length) {
    list.innerHTML = state.behindBranch
      ? (state.logError ? `<div class="pane-empty">error: ${esc(state.logError)}</div>`
        : '<div class="pane-empty">Already up to date: nothing to merge.</div>')
      : '<div class="pane-empty">No commits yet.</div>';
    return;
  }
  // history search: filter over the whole (uncapped) list, matching subject,
  // author, hash and tag names
  const q = state.logQuery.trim().toLowerCase();
  const shown = q
    ? state.log.filter((c) =>
        c.subject.toLowerCase().includes(q)
        || c.author.toLowerCase().includes(q)
        || c.hash.toLowerCase().includes(q)
        || (c.tags || []).some((t) => t.toLowerCase().includes(q)))
    : state.log;
  if (q && !shown.length) {
    list.innerHTML = `<div class="pane-empty">No commits match "${esc(state.logQuery.trim())}".</div>`;
    return;
  }
  // Large histories (tens of thousands of commits) are rendered in chunks:
  // the first chunk paints immediately so selecting a large repo feels
  // instant, the rest is appended in background slices. A newer render
  // supersedes an in-flight one through the generation token.
  state.shownLog = shown;
  const CHUNK = 500;
  let i = 0;
  const renderChunk = () => {
    if (gen !== renderLogGeneration) return;
    const frag = document.createDocumentFragment();
    const end = Math.min(i + CHUNK, shown.length);
    for (; i < end; i++) {
    const c = shown[i];
    const row = document.createElement('div');
    row.className = 'log-row';
    row.dataset.hash = c.hash;
    if (state.selectedCommits.has(c.hash)) row.classList.add('selected');
    const tagBadges = (c.tags || []).map((t) => `<span class="tag-badge">${esc(t)}</span>`).join('');
    const unpushed = !state.behindBranch && state.unpushed.has(c.hash)
      ? '<span class="unpushed-arrow" title="Not pushed yet">↑</span>' : '';
    row.innerHTML = `
      <div class="subject">${tagBadges}${esc(c.subject)}</div>
      <div class="meta"><span class="hash">${esc(c.hash)}</span> · ${esc(c.author)} · ${esc(relDate(c.date))}</div>${unpushed}`;
    row.addEventListener('click', (ev) => {
      if (ev.metaKey || ev.ctrlKey) {
        // mod-click toggles the commit in the multi-selection; the diff pane
        // only follows when the selection is back down to one commit
        if (state.selectedCommits.has(c.hash)) state.selectedCommits.delete(c.hash);
        else state.selectedCommits.add(c.hash);
        if (!state.selectedCommits.size) state.selectedCommits.add(c.hash);
        state.logAnchor = c.hash;
        if (state.selectedCommits.size === 1) {
          state.selectedCommit = [...state.selectedCommits][0];
          showCommitDiff(c);
        }
        highlightLogSelection();
        return;
      }
      if (ev.shiftKey && state.logAnchor) {
        // shift-click selects the range between the anchor and this commit
        const idx = (state.shownLog || []).map((x) => x.hash);
        const a = idx.indexOf(state.logAnchor);
        const b = idx.indexOf(c.hash);
        if (a !== -1 && b !== -1) {
          for (let k = Math.min(a, b); k <= Math.max(a, b); k++) state.selectedCommits.add(idx[k]);
          highlightLogSelection();
          return;
        }
      }
      state.selectedCommit = c.hash;
      state.selectedCommits = new Set([c.hash]);
      state.logAnchor = c.hash;
      highlightLogSelection();
      showCommitDiff(c);
    });
    // right-click popup: revert (normal mode) or cherry-pick (behind mode),
    // plus copy/paste of commits for cherry-picking across repos. With
    // several commits selected the popup offers only "Copy cherry pick".
    row.addEventListener('contextmenu', async (ev) => {
      ev.preventDefault();
      if (!state.selected) return;
      const hashes = orderedLogSelection();
      const multi = hashes.length > 1;
      const act = await api.popupHistoryMenu(state.selected, c.hash, c.subject, !!state.behindBranch, hashes.length);
      if (!act) return;
      if (act === 'copy') {
        await api.copyCherry(state.selected, hashes);
        setResult(`Copied ${hashes.length} commit(s) for cherry-pick.`, false);
        return;
      }
      if (multi) return;
      if (act === 'paste') {
        const clip = await api.getCherryClipboard();
        if (!clip) return;
        const r = await doCherryPick(clip.hashes, clip.repo);
        if (r && r.ok) {
          setResult(`Cherry-picked ${clip.hashes.length} commit(s) onto ${state.currentBranch}.`, false);
        }
        return;
      }
      if (act === 'cherry') {
        await doCherryPick(c.hash);
        return;
      }
      if (act === 'revert') {
        const r = await api.revertCommit(state.selected, c.hash);
        if (r.ok) {
          setResult(`Reverted ${c.hash} in a new commit.`, false);
          await Promise.all([refreshStatus(), refreshLog(), refreshBranches()]);
          await refreshCounts();
        } else {
          setResult(`Revert failed:\n${r.error || r.output || ''}`, true);
        }
        return;
      }
      if (act === 'undo') {
        // mixed reset: HEAD moves back one commit, the commit's changes stay
        // in the working tree (unstaged). The menu only offers this for the
        // last commit while unpushed; asked first, it's final.
        if (!confirm(`Undo commit ${c.hash}?\n\nHEAD moves back one commit; the commit's changes stay in the working tree.`)) return;
        const r = await api.undoLastCommit(state.selected, c.hash);
        if (r.ok) {
          setResult(`Undid commit ${c.hash}; its changes are back in the working tree.`, false);
          await Promise.all([refreshStatus(), refreshLog(), refreshBranches()]);
          await refreshCounts();
        } else {
          setResult(`Undo commit failed:\n${r.error || r.output || ''}`, true);
        }
      }
    });
      frag.appendChild(row);
    }
    list.appendChild(frag);
    if (i < shown.length) setTimeout(renderChunk, 0);
  };
  renderChunk();
  // the first chunk is in, so the content is tall enough to hold the old
  // scroll position; later chunks append below and never move it
  list.scrollTop = listTop;
  list.scrollLeft = listLeft;
  if (state.logTruncated) {
    const note = document.createElement('div');
    note.className = 'log-truncated';
    note.textContent = state.logTotal
      ? `showing ${state.log.length} of ${state.logTotal.toLocaleString()}, older commits hidden`
      : `showing the latest ${state.log.length} commits, older ones hidden`;
    list.appendChild(note);
  } else if (q) {
    const note = document.createElement('div');
    note.className = 'log-truncated';
    note.textContent = `${shown.length.toLocaleString()} of ${state.log.length.toLocaleString()} commits match`;
    list.appendChild(note);
  }
}

// Cherry-pick a commit onto the checked-out branch and report the result.
// Used by the behind-panel popup and by "Paste cherry pick". With a source
// repo (a sha copied from another repo), the commit is fetched from that
// repo's remote first when it is missing locally.
async function doCherryPick(hash, sourceRepo) {
  const r = await api.cherryPick(state.selected, hash, sourceRepo || null);
  if (r.ok) {
    const applied = (r.applied || []).length;
    const skipped = (r.skipped || []).length;
    const parts = [];
    if (applied) parts.push(`Cherry-picked ${applied} commit(s)`);
    if (skipped) parts.push(`skipped ${skipped} already on this branch`);
    setResult(parts.join(', ') + '.');
    await Promise.all([refreshStatus(), refreshCounts()]);
    await applyHistoryMode(); // in behind mode the commit is now in both branches
  } else if (r.conflicted) {
    const before = batchNote(r);
    setResult(`Cherry-pick has conflicts${before}. Conflicted files are marked with "!" in the changes list.\n${r.output || r.error}`, true);
  } else {
    setResult(`Cherry-pick failed${batchNote(r)}:\n${r.error || r.output || ''}`, true);
  }
  return r;
}

// "(N applied, M skipped)" for a cherry-pick that stopped partway.
function batchNote(r) {
  const a = (r.applied || []).length;
  const s = (r.skipped || []).length;
  return (a || s) ? ` (${a} applied, ${s} skipped)` : '';
}

// ---------- global refresh ----------

// Overlap guard: a refresh that is still running is never started again,
// no matter whether it came from the button or the auto-refresh timer.
let refreshing = false;

async function refreshCounts() {
  const statuses = await api.statuses(state.repoPaths);
  state.statuses = statuses;
  renderTree();
}

async function fullRefresh({ keepSelection = true, showIndicator = true, scan = true } = {}) {
  if (refreshing) return;
  refreshing = true;
  try {
    if (showIndicator) $('scan-indicator').textContent = 'Scanning…';
    if (scan) {
      // The tree walk is the expensive part of a refresh; the 5-second tick
      // skips it and only the manual refresh and the slow 30-second cycle
      // rescan, so picking a repo rarely queues behind a full scan.
      const tree = await api.scan();
      state.tree = Array.isArray(tree) ? tree : [];
      state.repoPaths = [];
      collectRepoPaths(state.tree, state.repoPaths);
    }
    await refreshCounts();
    if (showIndicator) $('scan-indicator').textContent = '';
    if (keepSelection && state.selected && state.repoPaths.includes(state.selected)) {
      await Promise.all([refreshStatus(), refreshLog(), refreshBranches()]);
    } else if (state.selected && !state.repoPaths.includes(state.selected)) {
      state.selected = null;
      $('status-empty').hidden = false;
      $('status-content').hidden = true;
      $('history-empty').hidden = false;
      $('history-content').hidden = true;
    }
    if (!state.tree.length) showTreeHint();
    else renderTree();
  } finally {
    refreshing = false;
  }
}

// Background refresh: everything the Refresh button does, every 5 seconds,
// silently (no "Scanning…" indicator) and never overlapping a running one.
setInterval(() => { fullRefresh({ showIndicator: false, scan: false }); }, 5000);
setInterval(() => { fullRefresh({ showIndicator: false }); }, 30000);

// ---------- repo actions ----------

async function runAction(label, fn) {
  setResult(`${label}…`);
  const r = await fn();
  if (r && r.ok) {
    setResult(`${label} done.`);
  } else {
    setResult(`${label} failed:\n${(r && r.error) || 'unknown error'}`, true);
  }
  await fullRefresh();
  return r;
}

// ---------- toolbar / init ----------

$('btn-add').addEventListener('click', async () => {
  const folder = await api.pickFolder();
  if (!folder) return;
  const r = await api.addRoot(folder);
  if (r && r.ok === false) { setResult(r.error, true); return; }
  await fullRefresh({ keepSelection: false });
});

// ---------- clone ----------

// Ask for a repository URL, target directory and clone name in the clone
// modal. Resolves with { url, dir, name }, or null when cancelled. The name
// follows the URL until the user edits it.
function askClone(destDir) {
  return new Promise((resolve) => {
    const modal = $('clone-modal');
    const input = $('clone-url');
    const dirInput = $('clone-dir');
    const nameInput = $('clone-name');
    const hint = $('clone-hint');
    // Default directory: the given dir, or next to the first tree root.
    let defaultDir = destDir;
    if (!defaultDir && state.tree.length && state.tree[0].path) {
      defaultDir = state.tree[0].path.replace(/[\\/]+$/, '').replace(/[\\/][^\\/]+$/, '');
    }
    dirInput.value = defaultDir || '';
    input.value = '';
    nameInput.value = '';
    let nameEdited = false;
    const derivedName = () =>
      input.value.trim().replace(/\/+$/, '').replace(/\.git$/, '').split('/').pop() || '';
    const updateHint = () => {
      const dir = dirInput.value.trim();
      const name = nameInput.value.trim() || derivedName() || 'repo';
      hint.textContent = dir ? `Cloning into ${dir}/${name}` : 'Cloning next to the first root and added to the tree.';
    };
    updateHint();
    modal.hidden = false;
    input.focus();
    const done = (val) => {
      modal.hidden = true;
      $('btn-clone-ok').removeEventListener('click', onOk);
      $('btn-clone-cancel').removeEventListener('click', onCancel);
      $('btn-clone-browse').removeEventListener('click', onBrowse);
      modal.removeEventListener('mousedown', onBackdrop);
      for (const el of [input, dirInput, nameInput]) el.removeEventListener('keydown', onKey);
      input.removeEventListener('input', onUrlInput);
      nameInput.removeEventListener('input', onNameInput);
      dirInput.removeEventListener('input', updateHint);
      resolve(val);
    };
    const submit = () => {
      const url = input.value.trim();
      if (!url) { input.focus(); return; }
      done({ url, dir: dirInput.value.trim() || null, name: nameInput.value.trim() || null });
    };
    const onOk = () => submit();
    const onCancel = () => done(null);
    const onBrowse = async () => {
      const d = await api.pickFolder();
      if (d) { dirInput.value = d; updateHint(); }
    };
    const onBackdrop = (e) => { if (e.target === modal) done(null); };
    const onUrlInput = () => {
      if (!nameEdited) nameInput.value = derivedName();
      updateHint();
    };
    const onNameInput = () => { nameEdited = true; updateHint(); };
    const onKey = (e) => {
      if (e.key === 'Enter') submit();
      if (e.key === 'Escape') done(null);
    };
    $('btn-clone-ok').addEventListener('click', onOk);
    $('btn-clone-cancel').addEventListener('click', onCancel);
    $('btn-clone-browse').addEventListener('click', onBrowse);
    modal.addEventListener('mousedown', onBackdrop);
    input.addEventListener('keydown', onKey);
    dirInput.addEventListener('keydown', onKey);
    nameInput.addEventListener('keydown', onKey);
    input.addEventListener('input', onUrlInput);
    nameInput.addEventListener('input', onNameInput);
    dirInput.addEventListener('input', updateHint);
  });
}

// Run the clone with the modal switched to progress mode: fields and buttons
// hidden, a progress bar fed by git's --progress output until it finishes.
// Stages are weighted into one overall percentage.
const CLONE_STAGE_WEIGHTS = {
  'Counting objects': [0, 5],
  'Compressing objects': [5, 10],
  'Receiving objects': [10, 85],
  'Resolving deltas': [85, 95],
  'Updating files': [95, 100],
};

async function runCloneWithProgress(spec, addRoot) {
  const modal = $('clone-modal');
  const fields = $('clone-fields');
  const btns = $('clone-btns');
  const prog = $('clone-progress');
  const fill = $('clone-progress-fill');
  const label = $('clone-progress-label');
  fields.hidden = true;
  btns.hidden = true;
  modal.hidden = false; // askClone hid it when it resolved; the bar shows in the modal
  prog.hidden = false;
  fill.style.width = '0%';
  label.textContent = 'Starting clone…';
  const off = api.onCloneProgress((d) => {
    const w = CLONE_STAGE_WEIGHTS[d.stage];
    if (w) fill.style.width = `${Math.round(w[0] + (w[1] - w[0]) * d.pct / 100)}%`;
    if (d.text) label.textContent = d.text;
  });
  try {
    return await api.clone(spec.url, spec.dir, spec.name, addRoot);
  } finally {
    off();
    prog.hidden = true;
    fields.hidden = false;
    btns.hidden = false;
    modal.hidden = true;
  }
}

async function cloneInto(spec, addRoot) {
  setResult(`Cloning ${spec.url}…`);
  const r = await runCloneWithProgress(spec, addRoot);
  if (r.ok) {
    setResult(`Cloned ${spec.url} into ${r.path}.`);
    await fullRefresh({ keepSelection: false });
  } else {
    setResult(`Clone failed:\n${r.error || ''}`, true);
  }
}

$('btn-clone').addEventListener('click', async () => {
  const r = await askClone(null);
  if (!r) return;
  await cloneInto(r, true); // toolbar clone is added as a tree root
});

// Right-click on a directory row in the tree: clone a repository into it.
$('tree').addEventListener('contextmenu', async (ev) => {
  const row = ev.target.closest('.tree-row');
  if (!row || !row.dataset.dir) return;
  ev.preventDefault();
  const dir = row.dataset.dir;
  const act = await api.menuTree(dir);
  if (act !== 'clone') return;
  const r = await askClone(dir);
  if (!r) return;
  await cloneInto({ ...r, dir: r.dir || dir }, false);
});

$('btn-refresh').addEventListener('click', () => fullRefresh());

$('btn-remove').addEventListener('click', async () => {
  if (!state.selected) { setResult('Select a repository in the tree first.', true); return; }
  const p = state.selected;
  const name = p.split('/').pop() || p;
  if (!confirm(`Remove "${name}" from the tree?\n\nThe repository itself is not deleted. Add its folder back with + to show it again.`)) return;
  await api.removeRepo(p);
  state.selected = null;
  await fullRefresh({ keepSelection: false });
});

$('btn-fetch').addEventListener('click', () => runAction('Fetch', () => api.fetch(state.selected)));
$('btn-pull').addEventListener('click', () => runAction('Pull', () => api.pull(state.selected)));
$('btn-push').addEventListener('click', () => runAction('Push', () => api.push(state.selected)));

// ---------- branches ----------

async function refreshBranches() {
  const sel = $('branch-select');
  // A branch picked for the behind view must survive a rebuild: auto-refresh
  // calls this every 5 seconds and would otherwise snap back to the
  // checked-out branch while the user is reading the behind list.
  const pick = state.branchPick && state.branchPick.repo === state.selected
    ? state.branchPick.name : null;
  if (!state.selected) return;
  const r = await api.branches(state.selected);
  if (r.error || !r.branches || !r.branches.length) {
    sel.innerHTML = '';
    sel.dataset.sig = '';
    const o = document.createElement('option');
    o.textContent = r.error || '(no branches)';
    sel.appendChild(o);
    return;
  }
  // Signature of the branch list. Auto-refresh calls this every 5 seconds:
  // when the list is unchanged the dropdown's DOM is left alone entirely, so
  // it does not flicker (a select whose options are replaced visibly flashes,
  // and it also closes an open popup).
  const sig = r.branches.map((b) => b.name + (b.current ? '*' : '')).join('|')
    + '|' + (r.upstream || []).map((b) => b.name).join('|')
    + '|' + (r.origin || []).map((b) => b.name).join('|');
  const want = pick && [...sel.options].some((o) => o.value === pick)
    ? pick : r.current;
  if (sel.dataset.sig === sig) {
    state.currentBranch = r.current;
    if (want && sel.value !== want) {
      sel.value = want;
      applyHistoryMode();
    }
    return;
  }
  sel.dataset.sig = sig;
  sel.innerHTML = '';
  for (const b of r.branches) {
    const o = document.createElement('option');
    o.value = b.name;
    o.textContent = b.current ? `${b.name} (current)` : b.name;
    sel.appendChild(o);
  }
  // remote-only branches under their own groups. The value is the full
  // upstream/<name> or origin/<name>; checkout turns it into a local branch
  // tracking it, merge and the behind view (git log current..origin/name)
  // accept the full name. origin/ lists only branches with no local twin,
  // so a locally checked-out branch is never shown twice.
  for (const [key, label] of [['upstream', 'upstream'], ['origin', 'origin']]) {
    if (r[key] && r[key].length) {
      const group = document.createElement('optgroup');
      group.label = label;
      for (const b of r[key]) {
        const o = document.createElement('option');
        o.value = b.name;
        o.textContent = b.name;
        group.appendChild(o);
      }
      sel.appendChild(group);
    }
  }
  // restore the picked branch when it still exists, else show the current one
  if (want) sel.value = want;
  state.currentBranch = r.current;
  sel.onchange = () => {
    state.branchPick = { repo: state.selected, name: sel.value };
    applyHistoryMode();
  };
  applyHistoryMode();
}

// History pane mode: with a branch other than the checked-out one picked in
// the dropdown, the panel becomes "BEHIND <branch>" and lists the commits the
// current branch is behind it, the ones Merge would bring in. Picking the
// current branch again (or checking out, merging, ...) restores the normal
// history view.
async function applyHistoryMode() {
  if (!state.selected) return;
  const picked = $('branch-select').value;
  if (!picked || !state.currentBranch || picked === state.currentBranch) {
    if (state.behindBranch) {
      state.behindBranch = null;
      state.logError = null;
      state.selectedCommit = null;
      state.selectedCommits.clear();
      state.logAnchor = null;
      restoreHistoryPane();
    }
    return;
  }
  state.behindBranch = picked;
  state.logError = null;
  state.selectedCommit = null;
  state.selectedCommits.clear();
  state.logAnchor = null;
  state.selectedFile = null;
  renderTree();
  $('history-pane').querySelector('.pane-header').textContent = `Behind ${picked}`;
  setDiff(`Commits in ${picked} not in ${state.currentBranch}`, 'Loading…');
  const res = await api.logRange(state.selected, `${state.currentBranch}..${picked}`);
  if (state.behindBranch !== picked) return; // selection changed while fetching
  if (res && res.error) {
    state.logError = res.error;
    state.log = [];
    state.logTruncated = false;
    state.logTotal = null;
  } else {
    state.log = (res && res.entries) || [];
    state.logTruncated = !!(res && res.truncated);
    state.logTotal = res ? res.total : null;
  }
  highlightLogSelection();
  renderLog();
  const behind = state.logTotal != null ? state.logTotal : state.log.length;
  if (state.behindBranch !== picked) return; // selection changed while fetching
  if (state.logError || !behind) {
    setDiff(`Commits in ${picked} not in ${state.currentBranch}`,
      state.logError ? `error: ${state.logError}` : 'Already up to date: nothing to merge.');
    return;
  }
  // Show the full diff the compared branch would bring into the current one
  // (three-dot: the changes on the picked side since the merge base).
  setDiff(`Diff ${state.currentBranch}...${picked}`, 'Loading…');
  const dr = await api.branchDiff(state.selected, state.currentBranch, picked, state.diffFull);
  if (state.behindBranch !== picked) return; // selection changed while fetching
  setDiff(`Diff ${state.currentBranch}...${picked}`,
    dr.error ? `error: ${dr.error}` : (dr.text || '(no differences)'));
}

// Back to the normal history view after behind mode: file history when a tree
// file is picked, repo history otherwise.
function restoreHistoryPane() {
  if (state.selectedFile) {
    $('history-pane').querySelector('.pane-header').textContent = `History — ${state.selectedFile}`;
    api.log(state.selected, [state.selectedFile]).then((res) => {
      if (state.behindBranch) return;
      state.log = (res && res.entries) || [];
      state.logTruncated = !!(res && res.truncated);
      state.logTotal = res ? res.total : null;
      highlightLogSelection();
      renderLog();
    });
  } else {
    $('history-pane').querySelector('.pane-header').textContent = 'History';
    refreshLog();
  }
}

$('btn-checkout').addEventListener('click', async () => {
  const name = $('branch-select').value;
  if (!name || !state.selected) return;
  await runAction(`Checkout ${name}`, () => api.checkout(state.selected, name));
  state.branchPick = null; // the dropdown follows the new current branch
  await refreshBranches();
});

$('btn-new-branch').addEventListener('click', () => {
  const inp = $('branch-name');
  inp.hidden = false;
  inp.value = '';
  inp.focus();
});

$('branch-name').addEventListener('keydown', async (e) => {
  if (e.key === 'Escape') { $('branch-name').hidden = true; return; }
  if (e.key !== 'Enter') return;
  const name = $('branch-name').value.trim();
  if (!name || !state.selected) return;
  $('branch-name').hidden = true;
  await runAction(`Create branch ${name}`, () => api.createBranch(state.selected, name));
  state.branchPick = null; // the dropdown follows the new current branch
  await refreshBranches();
});

$('btn-delete-branch').addEventListener('click', async () => {
  const name = $('branch-select').value;
  if (!name || !state.selected) return;
  const r = await api.branches(state.selected);
  const cur = (r.branches || []).find((b) => b.current);
  if (cur && cur.name === name) {
    setResult('Cannot delete the current branch. Check out another one first.', true);
    return;
  }
  if (name.startsWith('upstream/') || name.startsWith('origin/')) {
    setResult('Cannot delete a remote branch from here. Check it out to get a local branch, then delete that.', true);
    return;
  }
  if (!confirm(`Delete branch "${name}"? Local only, the remote is never touched.`)) return;
  await runAction(`Delete branch ${name}`, () => api.deleteBranch(state.selected, name));
  await refreshBranches();
});

$('btn-merge').addEventListener('click', async () => {
  const name = $('branch-select').value;
  if (!name || !state.selected) return;
  const r0 = await api.branches(state.selected);
  const cur = (r0.branches || []).find((b) => b.current);
  if (!cur || cur.name === name) {
    setResult('Pick a different branch to merge into the current one.', true);
    return;
  }
  if (!confirm(`Merge "${name}" into "${cur.name}"?`)) return;
  setResult(`Merging ${name}…`);
  const r = await api.merge(state.selected, name);
  if (r.ok) {
    setResult(`Merged ${name} into ${cur.name}.`);
  } else if (r.conflicted) {
    setResult(`Merged with conflicts. Conflicted files are marked with "!" in the changes list.\n${r.output || r.error}`, true);
  } else {
    setResult(`Merge failed:\n${r.error || 'unknown error'}`, true);
  }
  await fullRefresh();
  await refreshBranches();
});

// ---------- settings / editor ----------

async function openSettings() {
  const cfg = await api.getConfig();
  $('settings-editor').textContent = (cfg && cfg.editor) || 'System default';
  $('settings-modal').hidden = false;
}

$('btn-settings').addEventListener('click', openSettings);
$('btn-close-settings').addEventListener('click', () => { $('settings-modal').hidden = true; });
$('settings-modal').addEventListener('click', (e) => {
  if (e.target === $('settings-modal')) $('settings-modal').hidden = true;
});
$('btn-pick-editor').addEventListener('click', async () => {
  const p = await api.pickEditor();
  if (!p) return;
  await api.setConfig({ editor: p });
  $('settings-editor').textContent = p;
});
$('btn-default-editor').addEventListener('click', async () => {
  await api.setConfig({ editor: 'default' });
  $('settings-editor').textContent = 'System default';
});

async function openInEditor(repoPath, relPath) {
  if (!repoPath || !relPath) return;
  const r = await api.openInEditor(repoPath, relPath);
  if (!r || !r.ok) setResult((r && r.error) || `Could not open ${relPath}.`, true);
}

// ---------- operation log ----------

function appendOpRow(entry) {
  const list = $('oplog-list');
  const empty = list.querySelector('.oplog-empty');
  if (empty) empty.remove();
  const row = document.createElement('div');
  row.className = `oplog-row ${entry.ok ? 'ok' : 'fail'}`;
  row.title = `${entry.command}\n${entry.response || '(no output)'}`;
  row.innerHTML =
    `<span class="op-meta">${esc(entry.repo || '')}</span>` +
    `<span class="op-cmd">${esc(entry.command)}</span>` +
    (entry.response ? `<span class="op-resp"> — ${esc(entry.response)}</span>` : '');
  list.prepend(row);
  while (list.children.length > 300) list.removeChild(list.lastChild);
}

function initOpLog() {
  api.getOpLog().then((entries) => {
    for (const e of (entries || []).slice().reverse()) appendOpRow(e);
  });
  api.onOp((entry) => appendOpRow(entry));
}

$('btn-commit').addEventListener('click', async () => {
  const msg = $('commit-message').value.trim();
  if (!msg) { setResult('Type a commit message first.', true); return; }
  let r = await runAction('Commit', () => api.commit(state.selected, msg));
  // An empty merge commit (index matches HEAD while merging) needs a confirm:
  // it usually means the merged changes were lost before the commit.
  if (r && r.emptyMerge && confirm(r.error)) {
    r = await runAction('Commit', () => api.commit(state.selected, msg, { allowEmptyMerge: true }));
  }
  $('commit-message').value = '';
});

// Revert discards the selected (staged) changes: tracked files go back to
// HEAD, untracked and staged-new files are deleted. Ask first, it's final.
$('btn-revert').addEventListener('click', async () => {
  if (!state.selected || !state.selection.size) return;
  const s = state.lastStatus || {};
  if (s.merging) {
    setResult('A merge is in progress: the staged files belong to the merge. Conclude it with Commit first.', true);
    return;
  }
  const conflicted = new Set((s.conflicts || []).map((c) => c.file));
  const files = [...state.selection]
    .map((k) => k.slice(k.indexOf(':') + 1))
    .filter((f) => !conflicted.has(f));
  if (!files.length) { setResult('Conflicted files need manual resolution first.', true); return; }
  const lines = files.slice(0, 20).join('\n');
  const more = files.length > 20 ? `\n… and ${files.length - 20} more` : '';
  if (!confirm(`Revert changes in ${files.length} file(s)?\n\n${lines}${more}\n\nTracked files go back to HEAD, untracked files are deleted. This cannot be undone.`)) return;
  const r = await api.revert(state.selected, files);
  if (r.ok) {
    setResult('Reverted.', false);
    state.selection = new Set();
    state.anchor = null;
    state.changeCursor = null;
    await fullRefresh();
  } else {
    setResult(`Revert failed:\n${r.error}`, true);
  }
});

// Enter without shift commits (like GitHub Desktop)
$('commit-message').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    if (!$('btn-commit').disabled) $('btn-commit').click();
  }
});

// History search: filter the log list as you type. Escape clears and gives
// the focus back so keyboard scrolling of the list keeps working.
$('log-search').addEventListener('input', () => {
  state.logQuery = $('log-search').value;
  renderLog();
});
$('log-search').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.preventDefault();
    $('log-search').value = '';
    state.logQuery = '';
    renderLog();
    $('log-search').blur();
  }
});

// Right-click anywhere in the changes list shows the changes popup, also when
// the list is empty. When the click lands on a change row outside the
// selection, that row is selected first (standard behaviour), so the menu
// acts on what was pointed at.
$('changes-list').addEventListener('contextmenu', async (ev) => {
  ev.preventDefault();
  if (!state.selected) return;
  const row = ev.target.closest('.change-row');
  // A conflicted file gets its own menu: resolve by taking one branch's
  // contents, or open it in the editor for manual resolution.
  if (row && row.dataset.key.startsWith('conflicts:')) {
    const file = row.dataset.key.slice('conflicts:'.length);
    const act = await api.popupConflictMenu(state.selected, file);
    if (act === 'ours' || act === 'theirs') {
      const r = await runAction('Resolve', () => api.resolveConflict(state.selected, file, act));
      if (r && r.ok) state.selection.delete(row.dataset.key);
    } else if (act === 'manual') {
      openInEditor(state.selected, file);
    }
    return;
  }
  if (row && !state.selection.has(row.dataset.key)) {
    const prev = new Set(state.selection);
    state.selection = new Set([row.dataset.key]);
    state.anchor = row.dataset.key;
    applySelectionHighlight();
    updateSelToolbar();
    showChangesDiff();
    await syncStaging(prev);
  }
  const act = await api.popupChangesMenu(state.selected, state.selection.size, !!(state.lastStatus && state.lastStatus.merging));
  if (act === 'commit') {
    if (!$('btn-commit').disabled) $('btn-commit').click();
  } else if (act === 'revert') {
    $('btn-revert').click();
  } else if (act === 'stash') {
    const conflicted = new Set(((state.lastStatus || {}).conflicts || []).map((c) => c.file));
    const files = [...state.selection]
      .map((k) => k.slice(k.indexOf(':') + 1))
      .filter((f) => !conflicted.has(f));
    if (!files.length) { setResult('Conflicted files need manual resolution first.', true); return; }
    const r = await api.stash(state.selected, files);
    if (r.ok) {
      setResult(`Stashed ${files.length} file(s).`, false);
      state.selection = new Set();
      state.anchor = null;
      state.changeCursor = null;
      await fullRefresh();
    } else {
      setResult(`Stash failed:\n${[r.error, r.output].filter(Boolean).join('\n')}`, true);
    }
  } else if (act === 'unstash') {
    const r = await api.stashPop(state.selected);
    if (r.ok) {
      setResult('Stash applied to the working tree.', false);
      state.selection = new Set();
      state.anchor = null;
      state.changeCursor = null;
      await fullRefresh();
    } else if (r.conflicted) {
      setResult(`Unstash has conflicts. Conflicted files are marked with "!" in the changes list.\n${r.output || r.error}`, true);
      await fullRefresh();
    } else {
      // git can split its failure reason over stdout and stderr; show both
      const why = [r.error, r.output].filter(Boolean).join('\n');
      const hint = /would be overwritten/i.test(why)
        ? '\n\nCommit or stash your current changes first, then unstash again.'
        : '';
      setResult(`Unstash failed:\n${why}${hint}`, true);
    }
  } else if (act === 'drop') {
    const stashes = await api.stashList(state.selected);
    if (!stashes.length) return;
    if (!confirm(`Discard the latest stash?\n\n${stashes[0]}\n\nThis cannot be undone.`)) return;
    const r = await api.stashDrop(state.selected);
    if (r.ok) {
      setResult('Stash discarded.', false);
      await refreshStatus();
    } else {
      setResult(`Discard failed:\n${[r.error, r.output].filter(Boolean).join('\n')}`, true);
    }
  }
});

async function selectRepo(repoPath) {
  state.selected = repoPath;
  state.selectedCommit = null;
  state.selectedCommits.clear();
  state.logAnchor = null;
  state.selectedFile = null;
  state.behindBranch = null;
  state.currentBranch = null;
  state.logError = null;
  state.logTruncated = false;
  state.logTotal = null;
  state.logQuery = '';
  $('log-search').value = '';
  // Show the cached history right away so reselecting a large repo is
  // instant; refreshLog then fetches the current one in the background.
  const cached = state.logCache.get(repoPath);
  state.log = cached ? cached.entries : [];
  state.logTruncated = cached ? cached.truncated : false;
  state.logTotal = cached ? cached.total : null;
  state.logSig = cached ? cached.sig : null;
  if (cached) renderLog();
  state.unpushed = new Set();
  state.selection = new Set();
  state.anchor = null;
  state.changeCursor = null;
  $('history-pane').querySelector('.pane-header').textContent = 'History';
  $('history-empty').hidden = true;
  $('history-content').hidden = false;
  clearDiff('Select a file or a commit to see its diff.');
  $('status-empty').hidden = true;
  $('status-content').hidden = false;

  const node = findNode(state.tree, repoPath);
  $('repo-name').textContent = node ? node.name : repoPath;
  $('commit-message').value = '';
  setResult('');

  await Promise.all([refreshStatus(), refreshLog(), refreshBranches()]);
  renderTree();
}

// ---------- resizable panes ----------

// Drag a splitter to resize; double-click resets to the stylesheet default.
// Shared splitter-drag helper. The move handler is rAF-throttled so at most
// one layout happens per frame, which keeps dragging smooth with long lists.
function dragSplitter(el, onStart, onMove) {
  el.addEventListener('mousedown', (e) => {
    e.preventDefault();
    el.classList.add('dragging');
    const s = onStart(e);
    let raf = 0;
    let last = null;
    const apply = () => {
      raf = 0;
      if (last) onMove(s, last);
    };
    const move = (ev) => {
      last = ev;
      if (!raf) raf = requestAnimationFrame(apply);
    };
    const up = () => {
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      apply();
      el.classList.remove('dragging');
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });
}

// Drag a splitter to resize; double-click resets to the stylesheet default.
function setupSplitters() {
  dragSplitter(
    $('split-tree'),
    (e) => ({ pane: $('tree-pane'), startX: e.clientX, startW: $('tree-pane').getBoundingClientRect().width }),
    (s, ev) => {
      const w = Math.max(180, s.startW + ev.clientX - s.startX);
      s.pane.style.flex = 'none';
      s.pane.style.width = `${w}px`;
    }
  );
  $('split-tree').addEventListener('dblclick', () => {
    $('tree-pane').style.flex = '';
    $('tree-pane').style.width = '';
  });

  dragSplitter(
    $('split-status'),
    (e) => ({ pane: $('status-pane'), startX: e.clientX, startW: $('status-pane').getBoundingClientRect().width }),
    (s, ev) => {
      const w = Math.max(180, s.startW + ev.clientX - s.startX);
      s.pane.style.flex = 'none';
      s.pane.style.width = `${w}px`;
    }
  );
  $('split-status').addEventListener('dblclick', () => {
    $('status-pane').style.flex = '';
    $('status-pane').style.width = '';
  });

  dragSplitter(
    $('hsplit'),
    (e) => ({ startY: e.clientY, startH: $('log-list').getBoundingClientRect().height }),
    (s, ev) => {
      const top = $('log-list');
      const parentH = top.parentElement.getBoundingClientRect().height;
      const hh = Math.min(Math.max(60, s.startH + ev.clientY - s.startY), Math.max(60, parentH - 80));
      top.style.flex = `0 0 ${hh}px`;
    }
  );
  $('hsplit').addEventListener('dblclick', () => { $('log-list').style.flex = ''; });

  // splitter between the repo tree and the git op-log in the left pane
  dragSplitter(
    $('hsplit-tree'),
    (e) => ({ startY: e.clientY, startH: $('oplog-pane').getBoundingClientRect().height }),
    (s, ev) => {
      const hh = Math.min(Math.max(60, s.startH - (ev.clientY - s.startY)), 600);
      $('oplog-pane').style.height = `${hh}px`;
    }
  );
  $('hsplit-tree').addEventListener('dblclick', () => { $('oplog-pane').style.height = ''; });
}

function showTreeHint() {
  $('tree').innerHTML =
    '<div class="pane-empty">No repositories yet.<br><br>' +
    'Click "Add Repository…" above and pick your main repo (e.g. nap). ' +
    'Nested repos inside it are found automatically.</div>';
}

// Right-click popup on the diff pane: switch between hunks only ("as is")
// and whole file(s) with the changed lines marked in the same +/- layout.
// Only offered when a diff is shown, not the whole-file content view.
$('diff-pane').addEventListener('contextmenu', async (ev) => {
  ev.preventDefault();
  const isDiff = !!state.selectedCommit || !!state.behindBranch
    || (!!state.selected && !state.selectedFile);
  if (!isDiff) return;
  const act = await api.popupDiffMenu();
  if (act !== 'asis' && act !== 'full') return;
  if ((act === 'full') === state.diffFull) return;
  state.diffFull = act === 'full';
  if (state.behindBranch) { applyHistoryMode(); return; }
  if (state.selectedCommit) {
    const c = state.log.find((x) => x.hash === state.selectedCommit);
    if (c) showCommitDiff(c);
    return;
  }
  showChangesDiff();
});

(async function init() {
  setupSplitters();
  initOpLog();
  wireDiffRuler();
  const cfg = await api.getConfig();
  if (cfg && cfg.roots && cfg.roots.length) {
    await fullRefresh({ keepSelection: false });
  } else {
    showTreeHint();
  }
})();
