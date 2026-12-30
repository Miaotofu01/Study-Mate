// Build-time checks stay in the checkout. The delivered reader needs only Node.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {parseAst, Visitor} from 'vite';
import {readerRoutes} from './plugin/reader-contract.mjs';

const changed = what => '上游阅读器接口已变化，请核对 Codex 适配器：' + what;

function verifyServer(source) {
  const tree = parseAst(source);
  assert(tree.body.some(n => n.type === 'ExportNamedDeclaration' &&
    n.declaration?.id?.name === 'createReaderApp'), changed('createReaderApp'));
  assert(tree.body.some(n => n.type === 'ImportDeclaration' &&
    n.source.value === 'sidecar_sdk'), changed('sidecar_sdk'));
  const routes = [];
  new Visitor({
    CallExpression({callee, arguments: args}) {
      if (callee.object?.name !== 'app' || callee.property?.name !== 'api') return;
      if (args[0]?.type === 'Literal') routes.push(args[2]?.value + ' ' + args[0].value);
      else assert.equal(args[0]?.callee?.property?.name, 'mathAssetPath', changed('动态路由'));
    },
  }).visit(tree);
  assert.deepEqual(routes.sort(), [...readerRoutes].sort(), changed('API 路由清单'));
}

// Preserve the upstream session, quote codec, slot and draft lifecycle. Adapt
// one component at its syntax-tree boundary, never by matching text or labels.
export function adaptBoot(source) {
  const components = [];
  const hints = [];
  const bindings = new Set();
  new Visitor({
    AssignmentExpression({left, right}) {
      if (left.object?.name === 'hint' && left.property?.name === 'textContent') hints.push(right);
    },
    FunctionDeclaration(node) {
      bindings.add(node.id?.name);
      if (node.id?.name === 'AntigravityAskBox') components.push(node);
    },
    VariableDeclarator(node) { bindings.add(node.id.name); },
  }).visit(parseAst(source));
  assert.equal(components.length, 1, changed('AntigravityAskBox'));
  assert.equal(hints.length, 1, changed('启动提示'));
  for (const key of ['SessionCtx', 'React', 'sessionMap', 'registeredQuoteSource',
    'getDraftStore', 'applyDraftOccurrences', 'MAX_DRAFT_CHARS']) {
    assert(bindings.has(key), changed('问答接口 ' + key));
  }
  const {body} = components[0];
  const component = `{
    const session = React.useContext(SessionCtx);
    const id = session?.binding?.ctx?.sessionId || 'default';
    return React.createElement(window.StudyMateCodexAsk, {
      key: id, React, meta: sessionMap[id] || {}, store: getDraftStore(id),
      source: registeredQuoteSource, limit: MAX_DRAFT_CHARS,
      clearQuotes: () => applyDraftOccurrences(id, []),
    });
  }`;
  const edits = [
    [body, component],
    [hints[0], JSON.stringify('请确认本机 StudyMate 终端仍在运行。若已关闭，请重启并使用新链接。')],
  ];
  let script = source;
  for (const [node, text] of edits.sort(([a], [b]) => b.start - a.start)) {
    script = script.slice(0, node.start) + text + script.slice(node.end);
  }
  parseAst(script);
  return script;
}

export function buildReader({root, here, out}) {
  const from = path.join(root, 'antigravity/studymate/sidecars/reader');
  const load = p => {
    assert(fs.lstatSync(p).isFile(), changed(path.basename(p)));
    return fs.readFileSync(p, 'utf8');
  };
  const files = {
    'sidecar.mjs': load(path.join(from, 'main.mjs')),
    'index.html': load(path.join(from, 'index.html')),
    'host.js': load(path.join(from, 'host.js')),
    'boot.js': adaptBoot(load(path.join(from, 'boot.js'))),
    'preload.js': load(path.join(here, 'ask.inc.js')),
  };
  verifyServer(files['sidecar.mjs']);
  const scripts = [...files['index.html'].matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)]
    .map(m => m[1]);
  assert.deepEqual(scripts, ['/preload.js', '/host.js',
    ...['scheduler', 'react', 'react-dom', 'react-dom-client', 'react-jsx-runtime']
      .map(name => '/vendor/' + name + '.production.js'),
    '/studymate-client.js', '/boot.js'], changed('页面与脚本入口'));
  for (const [name, body] of Object.entries(files)) {
    fs.writeFileSync(path.join(out, name), body, {flag: 'wx'});
  }
}
