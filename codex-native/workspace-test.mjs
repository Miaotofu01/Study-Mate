// Exercise the packaged plugin with disposable home directories. No installed
// DSH, Antigravity, shell or real course data is needed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';

const plugin = fs.realpathSync.native(path.resolve(process.argv[2]));
const tmp = fileURLToPath(new URL('./.tmp/', import.meta.url));
fs.mkdirSync(tmp, {recursive: true});
const fixture = fs.mkdtempSync(path.join(tmp, 'workspace-'));
const mkdir = p => { fs.mkdirSync(p, {recursive: true}); return p; };
const put = (file, data) => {
  mkdir(path.dirname(file));
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data), {flag: 'wx'});
  return file;
};
const vars = ['STUDYMATE_WORKSPACE', 'LEARN_WORKSPACE', 'STUDYMATE_NOTES_HOME', 'STUDYMATE_CONFIG', 'DSH_HOME'];
function home(name) {
  for (const key of vars) delete process.env[key];
  const dir = mkdir(path.join(fixture, name));
  process.env.HOME = process.env.USERPROFILE = dir;
  assert.equal(os.homedir(), dir);
  return dir;
}
const root = home('standalone');
const load = file => import(pathToFileURL(path.join(plugin, file)).href);
const {resolve, serve, summary, json} = await load('runtime.mjs');
const {notesRoot, storeIdOf} = await load('lib/notes/store.ts');
const {version, upstreamVersion} = json(path.join(plugin, 'release.json'));
const cli = (...args) => spawnSync(process.execPath, [
  '--disable-warning=ExperimentalWarning', path.join(plugin, 'cli.mjs'), ...args,
], {encoding: 'utf8', windowsHide: true, timeout: 20000, cwd: root});
function success(...args) {
  const result = cli(...args);
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return JSON.parse(result.stdout);
}
function rejected(pattern, ...args) {
  const result = cli(...args);
  assert.equal(result.status, 1);
  assert.match(result.stderr, pattern);
}
const init = custom => resolve(custom, {initialize: true});
const defaultWs = path.join(root, 'StudyMate');
assert.match(cli('--help').stdout, /init/);
rejected(/运行 init/, 'doctor');
rejected(/--workspace/, 'init', '--workspace', defaultWs);
rejected(/绝对路径/, '--workspace', 'relative', 'init');
assert(!fs.existsSync(defaultWs));
const first = success('init');
assert.equal(first.workspace, defaultWs);
assert.equal(first.source, 'default');
assert.equal(first.version, version);
assert.equal(first.upstreamVersion, upstreamVersion);
assert.equal(first.notes, notesRoot(defaultWs));
assert.deepEqual(first.subjects, []);
const marker = put(path.join(defaultWs, '.learning', 'unchanged.txt'), 'marker');
assert.deepEqual(success('init'), first);
assert.deepEqual(success('status'), first);
assert.equal(fs.readFileSync(marker, 'utf8'), 'marker');
assert(!fs.existsSync(first.notes));
assert.throws(() => init(path.join(plugin, 'userdata')), /插件安装目录/);
if (process.platform === 'win32') {
  for (const invalid of ['C:relative', '\\missing-drive', '/missing-drive']) {
    assert.throws(() => init(invalid), /绝对路径/);
  }
}
console.log('OK standalone init, read-only diagnosis, CLI argument and path checks');

function dsh(dir, workspace, {release = upstreamVersion, yaml = false} = {}) {
  const base = path.join(dir, '.dsh'), engine = path.join(base, 'engine');
  put(path.join(engine, 'package.json'), {name: '@yunmiao/studymate', version: release});
  const cfg = yaml ? 'workspace: ' + JSON.stringify(workspace) + '\nroot: ' + JSON.stringify(engine) + '\n'
    : '# DSH\n' + JSON.stringify({workspace, root: engine}, null, 2);
  put(path.join(base, 'studymate-config.yaml'), cfg);
  return base;
}
function ag(dir, env, release = upstreamVersion) {
  const base = path.join(dir, '.gemini/config/plugins/studymate');
  put(path.join(base, 'plugin.json'), {name: 'studymate', version: release});
  put(path.join(base, 'sidecars/reader/sidecar.json'), {env});
}
function entries(workspace) {
  const file = put(path.join(path.dirname(workspace), 'study.yaml'), 'workspace: ' + JSON.stringify(workspace));
  return [undefined, '--workspace', 'STUDYMATE_WORKSPACE', 'LEARN_WORKSPACE', 'STUDYMATE_CONFIG']
    .map(source => () => {
      for (const key of vars) delete process.env[key];
      if (source === '--workspace') return resolve(workspace);
      if (source) process.env[source] = source === 'STUDYMATE_CONFIG' ? file : workspace;
      return resolve();
    });
}
{
  const dir = home('dsh');
  const ws = path.join(dir, '我的 课程');
  const notes = dsh(dir, ws, {yaml: true});
  const c = init();
  assert.equal(c.source, 'DSH');
  assert.equal(c.workspace, ws);
  assert.equal(c.notes, notes);
  process.env.DSH_HOME = notes;
  assert.equal(resolve().notes, notes);
}
{
  const dir = home('antigravity');
  ag(dir, {});
  const c = init();
  assert.equal(c.source, 'Antigravity');
  assert.equal(c.notes, path.join(dir, 'StudyMate/.learning'));
  assert.equal(c.versions.Antigravity, upstreamVersion);
}
const sharedHome = home('shared');
const ws = path.join(sharedHome, 'shared #1');
const notes = dsh(sharedHome, ws);
ag(sharedHome, {STUDYMATE_WORKSPACE: ws, STUDYMATE_NOTES_HOME: notes});
const shared = init();
for (const run of entries(ws)) {
  const c = run();
  assert.equal(c.workspace, ws);
  assert.equal(c.notes, notes);
  assert.equal(c.isolated, false);
  assert.deepEqual(c.versions, {DSH: upstreamVersion, Antigravity: upstreamVersion});
  assert.equal((await summary(c)).notes, notesRoot(notes));
}
if (process.platform === 'win32') assert.equal(resolve(ws.toLowerCase()).notes, notes);
const privateWs = path.join(sharedHome, 'private');
process.env.STUDYMATE_WORKSPACE = ws;
process.env.LEARN_WORKSPACE = privateWs;
process.env.STUDYMATE_NOTES_HOME = path.join(sharedHome, 'other');
assert.throws(() => resolve(), /笔记目录不一致/);
const sandbox = init(privateWs);
assert(sandbox.isolated);
assert.equal(sandbox.notes, privateWs);
assert.deepEqual(sandbox.versions, {});
assert.equal(process.env.STUDYMATE_WORKSPACE, ws);
assert.equal(process.env.STUDYMATE_NOTES_HOME, path.join(sharedHome, 'other'));
delete process.env.STUDYMATE_WORKSPACE;
const envNotes = mkdir(process.env.STUDYMATE_NOTES_HOME);
assert.equal(resolve().notes, envNotes);
console.log('OK DSH, Antigravity, shared versions and notes across all workspace selectors');

for (const mismatch of ['DSH', 'Antigravity', 'workspace', 'notes']) {
  const dir = home('conflict-' + mismatch);
  const workspace = path.join(dir, 'chosen');
  const wrong = upstreamVersion + '-mismatch';
  const store = dsh(dir, workspace, {release: mismatch === 'DSH' ? wrong : upstreamVersion});
  ag(dir, {
    STUDYMATE_WORKSPACE: mismatch === 'workspace' ? path.join(dir, 'other') : workspace,
    STUDYMATE_NOTES_HOME: mismatch === 'notes' ? dir : store,
  }, mismatch === 'Antigravity' ? wrong : upstreamVersion);
  for (const run of entries(workspace)) assert.throws(run, /版本|目录不一致/);
  assert.throws(() => init(workspace), /版本|目录不一致/);
  assert(!fs.existsSync(workspace));
  assert(init(path.join(dir, 'independent')).isolated);
}
{
  const dir = home('ambiguous');
  const workspace = path.join(dir, 'StudyMate');
  mkdir(notesRoot(path.join(workspace, '.learning')));
  assert.throws(() => init(), /其他位置的笔记库/);
  assert.throws(() => init(workspace), /其他位置的笔记库/);
  assert(!fs.existsSync(path.join(workspace, '.learning/subjects')));
}
{
  const dir = home('broken-config');
  put(path.join(dir, '.dsh/studymate-config.yaml'), '# invalid');
  assert.throws(() => init(), /workspace/);
  assert(init(path.join(dir, 'unrelated')).isolated);
  process.env.DSH_HOME = 'relative';
  assert.throws(() => init(), /DSH_HOME/);
  assert(resolve(path.join(dir, 'unrelated')).isolated);
}
{
  const dir = home('links');
  const target = mkdir(path.join(dir, 'target'));
  const alias = path.join(dir, 'linked');
  const lstat = fs.lstatSync;
  try {
    try { fs.symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir'); }
    catch (error) {
      if (!['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) throw error;
      console.log('Filesystem blocks symlinks. Simulating the linked parent with lstatSync.');
      fs.lstatSync = (p, options) => p === alias ? {isDirectory: () => false} : lstat(p, options);
    }
    assert.throws(() => init(path.join(alias, 'new')), /链接/);
  } finally { fs.lstatSync = lstat; }
  assert.deepEqual(fs.readdirSync(target), []);
}
console.log('OK conflict refusal before writes, unrelated isolated workspaces, linked parent rejection');

// Open both sessions after resolution. An implementation based on process.env
// would otherwise silently attach both readers to the last selected notebook.
const sessions = [];
try {
  for (const c of [shared, sandbox]) sessions.push(await serve(c));
  for (const [i, context] of [shared, sandbox].entries()) {
    const {url, origin} = sessions[i];
    const gate = await fetch(url, {redirect: 'manual'});
    assert.equal(gate.status, 303);
    const cookie = gate.headers.get('set-cookie').split(';')[0];
    const read = async route => {
      const res = await fetch(origin + '/api/studymate/' + route, {headers: {cookie}});
      assert.equal(res.status, 200);
      return res.json();
    };
    const other = i === 0 ? sandbox : shared;
    assert.equal((await read('library?ws=' + encodeURIComponent(other.workspace))).workspace, context.workspace);
    assert.equal((await read('notes')).storeId, storeIdOf(notesRoot(context.notes)));
  }
  console.log('OK two simultaneous Reader instances serve distinct course and notes paths');
} finally {
  for (const {server} of sessions) {
    server.closeAllConnections();
    server.close();
  }
}
