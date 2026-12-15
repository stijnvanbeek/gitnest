// Minimal syntax highlighters for the diff pane: comments, strings,
// preprocessor lines, keywords and numbers. Tokenizes the raw text and escapes
// each piece, so no HTML can sneak in through the diff content.
// Split out of app.js: pure text-in/HTML-out logic with no app state.

export function esc(s) {
  const div = document.createElement('div');
  div.textContent = s == null ? '' : String(s);
  return div.innerHTML;
}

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
export function highlightCode(lang, text, state) {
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
export function langForPath(p) {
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