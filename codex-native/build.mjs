import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { adaptOpenAiSkill } from '../bin/openai-skill-compat.mjs';
import { listFiles, writeZip } from '../bin/zip.mjs';
import { resolveReact, REACT_DIST_DIR } from '../lib/export/react.ts';
import { vendorFile, VENDOR_FILES, VENDOR_MODULES } from '../lib/export/page.ts';
import { buildReader } from './reader-build.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);
const read = file => fs.readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));
const sha256 = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const pretty = value => JSON.stringify(value, null, 2) + '\n';
const upstream = json(path.join(root, 'package.json'));

// Only the fork's revision is maintained here. The engine version comes from the checkout.
export function releaseFor(upstreamVersion, revision = 3) {
  assert.match(upstreamVersion, /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/);
  assert(Number.isSafeInteger(revision) && revision > 0);
  const [base, metadata] = upstreamVersion.split('+');
  const version = base + (base.includes('-') ? '.' : '-') + 'codex.' + revision + (metadata ? '+' + metadata : '');
  return { upstreamVersion, version };
}

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value, { flag: 'wx' });
}

function copy(from, to) {
  const stat = fs.lstatSync(from);
  if (stat.isDirectory() && !stat.isSymbolicLink()) {
    for (const name of fs.readdirSync(from).sort()) {
      if (name === '.DS_Store' || name === 'Thumbs.db') continue;
      if (/^(?:\.git|\.env(?:\..*)?|node_modules|\.learning|__pycache__|node24\.json)$|\.(?:log|bak|pyc)$/i.test(name)) {
        throw new Error('构建源含本机文件，请检查 ' + from + ' / ' + name);
      }
      copy(path.join(from, name), path.join(to, name));
    }
    return;
  }
  assert(stat.isFile() && !stat.isSymbolicLink(), '构建源只能是普通文件或目录 ' + from);
  if (/\.(?:cmd|sh)$/i.test(from)) {
    write(to, read(from).replace(/\r?\n/g, from.endsWith('.cmd') ? '\r\n' : '\n'));
  } else {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
  }
}

function buildClient() {
  // Always build the matching checkout. A previously generated dist/ can be stale.
  try {
    execFileSync(process.execPath, [path.join(root, 'scripts/build-client.mjs')], {
      cwd: root, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'],
    });
  } catch (cause) {
    throw new Error('客户端构建失败，请在仓库根目录用 Node.js 24 执行 npm ci 后重试。', { cause });
  }
  const report = json(path.join(root, 'dist/client-build-report.json'));
  assert.equal(report.moduleId, upstream.name);
  for (const [key, file] of [['entry', 'client.js'], ['chunk', 'client.notes.js']]) {
    assert.equal(sha256(path.join(root, 'dist', file)), report[key].sha256, file + ' 构建校验不一致');
  }
}

// Take the same bundled, licensed React builds as the offline exporter. Do not
// consult a user's NODE_PATH, npm root, React override or desktop profiles.
function bundleVendor(out) {
  const sources = resolveReact({ env: { DSH_HOME: REACT_DIST_DIR }, packageRoot: null, probeGlobal: false });
  assert.equal(sources.root, REACT_DIST_DIR);
  for (const [key, moduleId] of Object.entries({ ...VENDOR_MODULES, reactJsxRuntime: 'react/jsx-runtime' })) {
    const file = key === 'reactJsxRuntime' ? 'react-jsx-runtime.production.js' : path.basename(VENDOR_FILES[key]);
    write(path.join(out, 'vendor', file), vendorFile(moduleId, read(sources[key])).replace(/\r\n/g, '\n'));
  }
}

function bundleProtocols(out) {
  const preset = path.join(root, 'preset/skills');
  for (const name of fs.readdirSync(preset).sort()) {
    const dir = path.join(preset, name);
    if (!fs.existsSync(path.join(dir, 'SKILL.md'))) continue;
    const adapted = adaptOpenAiSkill(read(path.join(dir, 'SKILL.md')), name);
    // Skip the old export-only preamble. Never silently include host instructions
    // if a future upstream revision changes the document structure.
    const start = adapted.search(/^# [^#]/m);
    assert(start >= 0, '缺少教学协议正文标题 ' + name);
    const body = adapted.slice(start)
      .replace(/^.*(?:本宿主没有原生工具|本插件不含引擎|定位工作区与引擎|首次初始化.*工作区|npx -y @yunmiao).*$/gm, '')
      .replaceAll('<root>/skills/learning-system/references/', '<root>/protocols/learning-system/references/')
      .replaceAll('<root>/skills/<角色>/SKILL.md', '<root>/protocols/<角色>/guide.md')
      .replaceAll('OpenAI 宿主约定', 'Codex 的 skills/studymate/SKILL.md');
    const dest = path.join(out, 'protocols', name);
    write(path.join(dest, 'guide.md'), body);
    for (const sub of fs.readdirSync(dir)) if (sub !== 'SKILL.md') copy(path.join(dir, sub), path.join(dest, sub));
  }
  copy(path.join(root, 'openai/studymate/scripts/interaction_state.mjs'), path.join(out, 'scripts/interaction_state.mjs'));
  copy(path.join(root, 'openai/studymate/skills/learning-system/references/codex-interaction.md'),
    path.join(out, 'protocols/learning-system/references/codex-interaction.md'));
}

export function build({ parent = path.join(here, 'dist'), label } = {}) {
  assert(Number(process.versions.node.split('.')[0]) >= 24, '请使用 Node.js 24 或更新版本。');
  const release = releaseFor(upstream.version);
  label ??= release.version;
  assert(/^[a-zA-Z0-9][a-zA-Z0-9+._-]{0,95}$/.test(label) && !label.endsWith('.') &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(label), '构建名无效');
  fs.mkdirSync(parent, { recursive: true });
  assert(!fs.lstatSync(parent).isSymbolicLink(), '输出目录不能是链接');
  const market = path.join(parent, label);
  if (fs.existsSync(market)) throw new Error('构建目录已存在。请指定另一个名称以保留旧版 ' + market);
  buildClient();

  // Do not expose an incomplete marketplace to a concurrent installer.
  fs.mkdirSync(market);
  const out = path.join(market, 'plugins/studymate');
  const plugin = path.join(here, 'plugin');
  for (const name of fs.readdirSync(plugin)) {
    if (name !== '.codex-plugin') copy(path.join(plugin, name), path.join(out, name));
  }
  const manifest = '.codex-plugin/plugin.json';
  write(path.join(out, manifest), pretty({ ...json(path.join(plugin, manifest)), version: release.version }));
  write(path.join(out, 'release.json'), pretty(release));
  for (const file of ['LICENSE', 'schemas', 'templates', 'lib', 'bin/typescript-runtime.mjs', 'docs/规范', 'docs/adr', 'docs/使用']) {
    copy(path.join(root, file), path.join(out, file));
  }
  copy(path.join(root, 'docs/images/logo.png'), path.join(out, 'assets/logo.png'));
  copy(path.join(here, 'USAGE.md'), path.join(out, 'README.md'));
  for (const name of ['client.js', 'client.notes.js', 'client-notices.txt']) {
    copy(path.join(root, 'dist', name), path.join(out, 'client', name));
  }
  bundleVendor(out);
  bundleProtocols(out);
  buildReader({ root, here, out });
  const archive = path.join(market, 'studymate-codex.zip');
  writeZip(out, archive);
  const digest = sha256(archive);
  write(archive + '.sha256', digest + '  studymate-codex.zip\n');
  write(path.join(market, 'files.json'), pretty(Object.fromEntries(listFiles(out).map(({name, file}) => [name, sha256(file)]))));
  copy(path.join(here, 'marketplace.json'), path.join(market, '.agents/plugins/marketplace.json'));
  return { ...release, market, out, archive, sha256: digest };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length > 3) throw new Error('用法：node codex-native/build.mjs [新目录名]');
  const result = build({ label: process.argv[2] });
  console.log(result.market);
}
