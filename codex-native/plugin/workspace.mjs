import './bin/typescript-runtime.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const {readConfigObject} = await import('./lib/workspace.ts');
const {notesRoot} = await import('./lib/notes/store.ts');

const stat = p => fs.lstatSync(p, {throwIfNoEntry: false});
const same = (a, b) => path.relative(a, b) === '';
export const real = p => fs.realpathSync.native(p);

function absolute(p, label) {
  // Windows accepts e.g. \foo as absolute even though its drive depends on cwd.
  if (typeof p !== 'string' || !path.isAbsolute(p) ||
      (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(p))) {
    throw Error(label + ' 需要本机绝对路径');
  }
  return path.resolve(p);
}

export function guard(p) {
  if (!stat(p)?.isDirectory() || !same(real(p), p)) {
    throw Error('缺失目录或遇到链接，请核对 ' + p);
  }
  return p;
}

// Validate the closest existing ancestor *before* creating a directory. Never
// follow a dangling symlink or junction into another workspace, even on init.
function ensureDirectory(dir) {
  if (!stat(dir)) {
    const parent = path.dirname(dir);
    if (parent === dir) throw Error('工作区所在磁盘不可用');
    ensureDirectory(parent);
    try { fs.mkdirSync(dir, {mode: 0o700}); }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  guard(dir);
}

function configured(file) {
  const value = readConfigObject(file);
  if (!value?.workspace) throw Error('无法从配置读取 workspace，请核对 ' + file);
  return value;
}

function metadata(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch { throw Error('请检查 StudyMate 安装信息 ' + file); }
}

function requestedWorkspace(custom, env) {
  if (custom !== undefined && custom !== null) {
    return {workspace: absolute(custom, '--workspace'), source: '--workspace'};
  }
  for (const source of ['STUDYMATE_WORKSPACE', 'LEARN_WORKSPACE', 'STUDYMATE_CONFIG']) {
    if (!env[source]) continue;
    const value = source === 'STUDYMATE_CONFIG'
      ? configured(absolute(env[source], source)).workspace : env[source];
    return {workspace: absolute(value, source), source};
  }
  return {};
}

// Discover paths before checking versions. An isolated test workspace must not
// depend on either desktop installation. Selecting a shared path explicitly,
// however, must not bypass that installation's checks or split its notes store.
function choose(custom, upstreamVersion) {
  const home = os.homedir(), env = process.env;
  const request = requestedWorkspace(custom, env);
  const fallback = path.join(home, 'StudyMate');
  const ag = path.join(home, '.gemini/config/plugins/studymate');
  const sidecar = path.join(ag, 'sidecars/reader/sidecar.json');
  let dsh;
  const clients = [];
  const errors = [];
  try {
    dsh = absolute(env.DSH_HOME || path.join(home, '.dsh'), 'DSH_HOME');
    const cfg = path.join(dsh, 'studymate-config.yaml');
    if (stat(cfg)) {
      const config = configured(cfg);
      clients.push({
        name: 'DSH', workspace: absolute(config.workspace, 'DSH 工作区'), notes: dsh,
        root: config.root ?? path.join(dsh, 'profiles/desktop/node_modules/@yunmiao/studymate'),
        manifest: 'package.json',
      });
    }
  } catch (error) { errors.push(error); }
  try {
    if (stat(sidecar)) {
      const {env: other = {}} = metadata(sidecar);
      if (!other || typeof other !== 'object' || Array.isArray(other)) {
        throw Error('请检查反重力的 StudyMate 阅读面板环境配置');
      }
      const dir = absolute(other.STUDYMATE_WORKSPACE || other.LEARN_WORKSPACE ||
        clients[0]?.workspace || fallback, '反重力工作区');
      clients.push({
        name: 'Antigravity', workspace: dir, notes: other.STUDYMATE_NOTES_HOME || path.join(dir, '.learning'),
        root: ag, manifest: 'plugin.json',
      });
    }
  } catch (error) { errors.push(error); }

  const workspace = request.workspace || clients[0]?.workspace || fallback;
  const matches = client => same(client.workspace, workspace) ||
    (fs.existsSync(workspace) && fs.existsSync(client.workspace) && same(real(workspace), real(client.workspace)));
  const shared = clients.some(matches);
  if (errors.length && (!request.workspace || shared || same(workspace, fallback))) throw errors[0];
  if (shared && !clients.every(matches)) throw Error('DSH 与反重力的课程目录不一致，请先核对两端配置。');

  const versions = {};
  let notes = request.source !== '--workspace' && env.STUDYMATE_NOTES_HOME
    ? absolute(env.STUDYMATE_NOTES_HOME, 'STUDYMATE_NOTES_HOME') : undefined;
  const explicitNotes = Boolean(notes);
  if (shared) {
    for (const client of clients) {
      const manifest = path.join(absolute(client.root, client.name + ' 引擎'), client.manifest);
      const version = metadata(manifest)?.version;
      if (version !== upstreamVersion) {
        throw Error(client.name + ' 的 StudyMate 版本与本插件引擎 ' + upstreamVersion + ' 不匹配。请先核对兼容性。');
      }
      versions[client.name] = version;
      const clientNotes = absolute(client.notes, client.name + ' 笔记根目录');
      if (notes && !same(notes, clientNotes)) {
        throw Error('笔记目录不一致，请核对 DSH、反重力及 STUDYMATE_NOTES_HOME。');
      }
      notes = clientNotes;
    }
  }

  notes ??= workspace;
  if (!explicitNotes) {
    // Do not silently open a fresh store after a client has been removed.
    const candidates = [workspace, path.join(workspace, '.learning')];
    if (dsh && same(workspace, fallback)) candidates.push(dsh);
    if (candidates.some(dir => !same(dir, notes) && stat(notesRoot(dir)))) {
      throw Error('发现其他位置的笔记库，请核对后明确设置 STUDYMATE_WORKSPACE 和 STUDYMATE_NOTES_HOME。');
    }
  }
  const source = request.source || Object.keys(versions).join('+') || 'default';
  return {workspace, notes, versions, source, isolated: !shared && same(notes, workspace)};
}

export function openWorkspace(custom, {upstreamVersion, plugin, initialize}) {
  const selected = choose(custom, upstreamVersion);
  const {workspace, notes} = selected;
  const learning = path.join(workspace, '.learning');
  const subjects = path.join(learning, 'subjects');
  const notebook = notesRoot(notes);
  for (const dir of [learning, notebook]) {
    const rel = path.relative(plugin, dir);
    if (rel === '' || (!path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..')) {
      throw Error('学习数据不能写入插件安装目录');
    }
  }
  if (!same(workspace, notes) && !same(learning, notes)) guard(notes);
  if (stat(notebook)) guard(notebook);
  if (initialize) ensureDirectory(subjects);
  for (const dir of [workspace, learning, subjects]) {
    if (!stat(dir)) throw Error('学习工作区尚未初始化，请核对目录后运行 init。工作区 ' + workspace);
    guard(dir);
  }
  return {...selected, workspace: real(workspace), notes: real(notes), subjects: real(subjects)};
}
