// No runtime dependencies; mutations are restricted to the upstream manual CI run.
import { appendFileSync, closeSync, existsSync, fsyncSync, ftruncateSync, mkdtempSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const REPOSITORY = 'Miaotofu01/Study-Mate';
const PACKAGE = '@yunmiao/studymate';
const REGISTRY = 'https://registry.npmjs.org/';
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const RELEASE_TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?$/;
const TAG_MARKER = 'StudyMate release metadata\n';
const OPENAI_ASSET = 'studymate-openai.zip';
const INSTALLATION_START = '<!-- studymate-installation -->';
const INSTALLATION_END = '<!-- /studymate-installation -->';
const GITHUB_RELEASE_BODY_LIMIT = 125_000;
const STATE = () => join(process.env.RUNNER_TEMP || tmpdir(), 'studymate-release-state.json');

function command(name, args, { cwd = process.cwd(), input, allowFailure = false } = {}) {
  const result = spawnSync(name, args, { cwd, input, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (!allowFailure && (result.error || result.status !== 0)) {
    throw new Error(`${name} ${args[0]} failed: ${result.error?.message || result.stderr || result.stdout}`);
  }
  return result;
}
function git(args, cwd) { return command('git', args, { cwd }).stdout.trimEnd(); }
function optionalGit(args, cwd) {
  const result = command('git', args, { cwd, allowFailure: true });
  return result.status === 0 ? result.stdout.trimEnd() : null;
}
function jsonFile(file) { return JSON.parse(readFileSync(file, 'utf8')); }
function writeJson(file, data) { writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`); }
function summary(text) {
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n\n`);
}

export function bumpVersion(version, bump) {
  if (!VERSION.test(version) || !['patch', 'minor', 'major'].includes(bump)) throw new Error('Expected a stable x.y.z version and patch/minor/major.');
  const parts = version.split('.').map(BigInt);
  const index = { major: 0, minor: 1, patch: 2 }[bump];
  parts[index] += 1n;
  for (let i = index + 1; i < 3; i++) parts[i] = 0n;
  return parts.join('.');
}

function markdown(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replace(/[\\`*_[\]#]/g, '\\$&');
}

const RELEASE_GROUPS = [
  { key: 'improvement', title: '新增与改进' },
  { key: 'fix', title: '修复' },
  { key: 'other', title: '其他' },
  { key: 'maintenance', title: '维护与内部' },
];
const TYPE_GROUPS = {
  feat: 'improvement', perf: 'improvement',
  fix: 'fix',
  docs: 'maintenance', test: 'maintenance', chore: 'maintenance',
  refactor: 'maintenance', ci: 'maintenance', build: 'maintenance', style: 'maintenance',
};
const CONVENTIONAL_TITLE = /^([a-z]+)(?:\(([^()]+)\))?(!)?:\s+(.+)$/s;

function classifyPull(title) {
  const value = String(title).trim();
  const match = CONVENTIONAL_TITLE.exec(value);
  if (!match) return { group: 'other', scope: null, description: value, breaking: false };
  const [, type, scope, breaking, description] = match;
  return {
    group: TYPE_GROUPS[type.toLowerCase()] ?? 'other',
    scope: scope?.trim() || null,
    description: description.trim(),
    breaking: Boolean(breaking),
  };
}

/** PR 按用户视角分组：feat/perf 在「新增与改进」，fix 在「修复」，docs/test/chore 等收进
 * 「维护与内部」，没有 Conventional 前缀的放「其他」。组内按 scope 分子标题，顺序按 PR 号；
 * `type(scope):` 前缀不进正文，`!` 保留为「破坏性变更」标注。 */
function groupedPullLines(pulls, url) {
  const groups = new Map(RELEASE_GROUPS.map(group => [group.key, { title: group.title, plain: [], scopes: new Map() }]));
  for (const pr of [...pulls].sort((a, b) => a.number - b.number)) {
    const item = classifyPull(pr.title);
    const group = groups.get(item.group);
    const line = `- ${markdown(item.description)}${item.breaking ? '（破坏性变更）' : ''} ([#${pr.number}](${url}/pull/${pr.number}))`;
    if (item.scope) {
      if (!group.scopes.has(item.scope)) group.scopes.set(item.scope, []);
      group.scopes.get(item.scope).push(line);
    } else {
      group.plain.push(line);
    }
  }
  const lines = [];
  for (const group of groups.values()) {
    if (!group.plain.length && !group.scopes.size) continue;
    lines.push(`### ${group.title}`, '');
    if (group.plain.length) lines.push(...group.plain, '');
    for (const [scope, items] of group.scopes) lines.push(`#### ${markdown(scope)}`, '', ...items, '');
  }
  return lines;
}

export function releaseNotes({ version, baseTag, commits, pulls, date, repository = REPOSITORY }) {
  const url = `https://github.com/${repository}`;
  const lines = [`## [${version}](${url}/releases/tag/v${version}) - ${date}`, ''];
  if (pulls.length) lines.push(...groupedPullLines(pulls, url));
  lines.push('### 所有提交', '');
  for (const commit of commits) {
    lines.push(`- ${markdown(commit.subject)} ([${commit.sha.slice(0, 7)}](${url}/commit/${commit.sha}))`);
    if (commit.body.trim()) lines.push('', ...commit.body.trim().split(/\r?\n/).map(line => `  > ${markdown(line)}`), '');
  }
  lines.push('', baseTag ? `[完整比较](${url}/compare/${baseTag}...v${version})` : '首次生成更新记录，包含当前版本之前的全部仓库提交。');
  return `${lines.join('\n').trim()}\n`;
}

export function addChangelog(previous, version, notes) {
  const marker = `<!-- studymate-release:v${version} -->`;
  if (previous.includes(marker) || new RegExp(`^## \\[?${version.replaceAll('.', '\\.')}[\\] \\(]`, 'm').test(previous)) {
    throw new Error(`CHANGELOG already contains ${version}.`);
  }
  const block = `${marker}\n${notes.trim()}\n<!-- /studymate-release:v${version} -->\n\n`;
  if (!previous.trim()) return `# 更新记录\n\n${block}`;
  const heading = previous.match(/^# [^\r\n]+\r?\n(?:\r?\n)?/);
  return heading ? `${heading[0]}${block}${previous.slice(heading[0].length)}` : `${block}${previous}`;
}

export function notesFromChangelog(changelog, version) {
  const start = `<!-- studymate-release:v${version} -->\n`;
  const end = `<!-- /studymate-release:v${version} -->`;
  const offset = changelog.indexOf(start);
  const finish = changelog.indexOf(end, offset + start.length);
  if (offset < 0 || finish < 0) throw new Error(`Missing release notes for ${version}.`);
  return changelog.slice(offset + start.length, finish).trim();
}

export function releasePlan(cwd, source, bump) {
  if (!/^[0-9a-f]{40}$/.test(source)) throw new Error('Expected an exact source commit SHA.');
  const pkg = JSON.parse(git(['show', `${source}:package.json`], cwd));
  if (pkg.name !== PACKAGE) throw new Error(`Unexpected package ${pkg.name}.`);
  const version = bumpVersion(pkg.version, bump);
  const tag = `v${version}`;
  const existing = optionalGit(['rev-parse', '--verify', `refs/tags/${tag}^{commit}`], cwd);
  if (existing) {
    const annotation = git(['for-each-ref', '--format=%(contents)', `refs/tags/${tag}`], cwd);
    if (!annotation.startsWith(TAG_MARKER)) throw new Error(`${tag} already exists and was not created by this workflow.`);
    const metadata = JSON.parse(annotation.slice(TAG_MARKER.length));
    if (metadata.repository !== REPOSITORY || metadata.source !== source || metadata.bump !== bump || metadata.version !== version) {
      throw new Error(`${tag} belongs to a different release. Refusing to overwrite it.`);
    }
    if (git(['rev-parse', `${existing}^`], cwd) !== source) throw new Error(`${tag} is not based on the tested source commit.`);
    const changed = git(['diff-tree', '--no-commit-id', '--name-only', '-r', existing], cwd).split('\n');
    if (changed.some(file => !['package.json', 'CHANGELOG.md', 'package-lock.json', 'npm-shrinkwrap.json'].includes(file))) {
      throw new Error(`${tag} changes files outside release metadata.`);
    }
    const taggedPackage = JSON.parse(git(['show', `${existing}:package.json`], cwd));
    if (taggedPackage.name !== PACKAGE || taggedPackage.version !== version) throw new Error(`${tag} has an unexpected package version.`);
    return { ...metadata, tag, commit: existing, retry: true };
  }
  const baseTag = git(['tag', '--merged', source, '--list', 'v*', '--sort=-version:refname'], cwd)
    .split('\n').find(value => RELEASE_TAG.test(value)) || null;
  if (baseTag && git(['rev-parse', `${baseTag}^{commit}`], cwd) === source) throw new Error('No commits since the latest release.');
  if (baseTag && VERSION.test(baseTag.slice(1)) && baseTag !== `v${pkg.version}`) {
    throw new Error(`package.json (${pkg.version}) and latest release (${baseTag}) disagree.`);
  }
  if (baseTag) {
    const previous = baseTag.slice(1).split('.').map(BigInt);
    if (previous.length === 2) previous.push(0n); // Historical tag v0.1 predates npm 0.1.1.
    const current = pkg.version.split('.').map(BigInt);
    const difference = current.map((value, i) => value - previous[i]).find(value => value !== 0n);
    if (difference < 0n) throw new Error(`package.json (${pkg.version}) is behind the latest release (${baseTag}).`);
  }
  const range = baseTag ? `${baseTag}..${source}` : source;
  const commits = git(['rev-list', '--reverse', range], cwd).split('\n').filter(Boolean).map(sha => {
    const [subject, ...body] = git(['show', '-s', '--format=%s%n%b', sha], cwd).split('\n');
    return { sha, subject, body: body.join('\n') };
  });
  if (!commits.length) throw new Error('No commits to release.');
  return { repository: REPOSITORY, source, bump, version, tag, baseTag, commits, retry: false };
}

async function github(path, { method = 'GET', body, missing = false } = {}) {
  const response = await fetch(`https://api.github.com/repos/${REPOSITORY}${path}`, {
    method, headers: { Authorization: `Bearer ${process.env.GH_TOKEN}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30_000),
  });
  if (missing && response.status === 404) return null;
  if (!response.ok) throw new Error(`GitHub ${method} ${path}: HTTP ${response.status} ${await response.text()}`);
  return response.json();
}

export async function mergedPullRequests(commits, request = github) {
  const found = new Map();
  // GitHub's commit association endpoint also handles squash and rebase merges.
  for (let offset = 0; offset < commits.length; offset += 4) {
    await Promise.all(commits.slice(offset, offset + 4).map(async ({ sha }) => {
      for (let page = 1; ; page++) {
        const rows = await request(`/commits/${sha}/pulls?per_page=100&page=${page}`);
        for (const pr of rows) {
          if (pr.merged_at && pr.base?.ref === 'main' && pr.base?.repo?.full_name === REPOSITORY) found.set(pr.number, pr);
        }
        if (rows.length < 100) break;
      }
    }));
  }
  return [...found.values()];
}

function requireWorkflow() {
  if (process.env.GITHUB_ACTIONS !== 'true' || process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch' ||
      process.env.GITHUB_REPOSITORY !== REPOSITORY || process.env.GITHUB_REF !== 'refs/heads/main') {
    throw new Error('Publishing is only allowed from the upstream main workflow_dispatch run.');
  }
  if (!process.env.GH_TOKEN) throw new Error('Missing the workflow GitHub token.');
}

// 正式包的客户端入口（ADR-0015 §2、ADR-0019）：package.json 的 exports["./client"] 指向 dist/client.js，
// 由 `build:client` 产出；它旁边的 client-notices.txt 是那份 bundle 的第三方许可全文；
// client.notes.js 是入口按需拉的懒分块（笔记组件/编辑器/限域样式/私有字体），exports 不新增第二条子路径。
// 三张表都对不上就会出事：白名单少了它们 → 每次发布卡在打包校验；**放成 `dist/**` 通配** →
// 网页验收产物（dist/notes-preview/）、构建报告（dist/client-build-report.json）跟着发出去。
export const CLIENT_ENTRY = 'dist/client.js';
export const CLIENT_CHUNK = 'dist/client.notes.js';
export const CLIENT_NOTICES = 'dist/client-notices.txt';

/**
 * `npm pack --json` 的载荷。npm 11 及以前打出来是**数组**，npm 12 起改成**以包名为键的对象**：
 * 两处按数组取下标的地方（`test_bundle.mjs` 与 `packPackage()`）都会拿到 `undefined`，
 * 于是本地在 npm 12 上门禁必红、发布脚本抛 `Cannot read properties of undefined`（#250）。
 *
 * 我们一次只打一个包，所以两种形状取到的都是那唯一一项；认不出来的形状直接报错——
 * 打包校验宁可红，也不能拿 `undefined` 当成「校验过了」。
 */
export function packEntry(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    throw new Error(`npm pack --json 的输出不是 JSON：${error.message || error}`);
  }
  const entries = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' ? Object.values(parsed) : null;
  if (!entries || entries.length !== 1 || !entries[0] || typeof entries[0] !== 'object') {
    throw new Error(`npm pack --json 的形状认不出来（npm 11 是数组，npm 12 起是以包名为键的对象）：${String(stdout).slice(0, 200)}`);
  }
  return entries[0];
}

export function validatePack(pack) {
  if (pack.name !== PACKAGE || !VERSION.test(pack.version)) throw new Error('Unexpected npm package identity.');
  const files = pack.files.map(file => file.path);
  // dist/ 只认这两个**完整路径**，其它 dist 产物一律不发；lib/ 仍是 Client 半（旧阅读端
  // lib/client.js，构建的输入）与 Host 半的共享模块。
  // 别把两个名字写成「client(-notices) 再跟 (js|txt)」那种可选式：那不是两个名字，
  // 组合出来还放行 dist/client.txt 与 dist/client-notices.js——白名单只该认出确实要发的路径。
  // 根级的 README* / LICEN[CS]E* / COPYING* **不归 files 管**：npm 一定会把它们打进 tarball
  // （`files: ["lib"]` 的包照样进 README.en.md，npm 11 实测）。白名单认下这批——npm 塞进来、
  // 我们自己拦下，发布就卡在打包校验这步：#155（README.en.md，2026-10-10 的 Release）。
  const allowed = /^(?:package\.json|cordis\.patch\.yml|CHANGELOG\.md|README(?:\.[^/]*)?|LICEN[CS]E(?:\.[^/]*)?|COPYING(?:\.[^/]*)?|locale\/[^/]+\.json|dist\/client\.js|dist\/client\.notes\.js|dist\/client-notices\.txt|bin\/[^/]+\.(?:mjs|ts)|lib\/.+|openai\/studymate\/(?:\.codex-plugin\/plugin\.json|scripts\/[^/]+\.mjs|skills\/learning-system\/references\/[^/]+\.md)|antigravity\/studymate\/.+|preset\/(?:learning|qa|skills)\/.+|schemas\/[^/]+\.json|templates\/.+|docs\/(?:[^/]+\/)*[^/]+\.md|docs\/images\/.+)$/u;
  for (const file of files) {
    if (!allowed.test(file) || /(^|\/)(?:\.env(?:\..*)?|\.npmrc|\.git|node_modules|__pycache__|\.DS_Store|[^/]+\.pyc)(\/|$)/.test(file)) {
      throw new Error(`Unexpected or private file in npm tarball: ${file}.`);
    }
  }
  for (const required of ['cordis.patch.yml', CLIENT_ENTRY, CLIENT_CHUNK, CLIENT_NOTICES, 'bin/dsh-plugin.ts', 'bin/studymate.mjs', 'bin/skill-compat.mjs', 'bin/openai-plugin.mjs', 'bin/openai-skill-compat.mjs', 'lib/preset.ts', 'locale/en.json', 'locale/zh.json', 'docs/images/icon.png', 'openai/studymate/.codex-plugin/plugin.json', 'docs/使用/Codex与ChatGPT.md', 'preset/learning/agent.cordis.yml', 'preset/qa/agent.cordis.yml', 'preset/skills/learning-system/SKILL.md', 'antigravity/studymate/plugin.json']) {
    if (!files.includes(required)) throw new Error(`npm tarball is missing ${required}.`);
  }
  for (const prefix of ['schemas/', 'templates/', 'docs/', 'locale/']) if (!files.some(file => file.startsWith(prefix))) throw new Error(`npm tarball is missing ${prefix}.`);
  // #197：工作区数据骨架里的 lab 骨架——出题角色照抄的那一份（判分入口固定叫 check.sh，
  // 两个运行入口各一个）。前缀检查只证明 `templates/` 里有东西，认不出骨架整份丢了；
  // 这几个文件是它的代表。
  for (const required of ['templates/lab/0000-示例/check.sh', 'templates/lab/干净态.sh',
    'templates/lab/作答态.sh', 'templates/lab/自检.sh']) {
    if (!files.includes(required)) throw new Error(`npm tarball is missing ${required}.`);
  }
  for (const required of ['bin/openai-interaction.mjs', 'bin/openai-skill-ui.mjs',
    'openai/studymate/scripts/interaction_state.mjs', 'openai/studymate/skills/learning-system/references/codex-interaction.md']) {
    if (!files.includes(required)) throw new Error(`npm tarball is missing ${required}.`);
  }
}

/** 构建客户端 bundle（`scripts/build-client.mjs`）：`exports["./client"]` 要的 dist/client.js
 * 与它旁边的许可全文。解包后的客户端工具全在 devDependencies 里，所以调用方必须先
 * `npm ci --include=dev`。 */
export function buildClient(execute = command) {
  execute('npm', ['run', '--silent', 'build:client']);
}

/** 每次真正打包之前都把客户端产物重新构建一遍：`npm pack` 带 `--ignore-scripts`，prepack
 * 不会触发，产物只能由这条路径自己保证。顺序是硬的——先构建、后打包；构建失败就不打包，
 * 旧产物不得混进 tarball。`prepack` 是本地 `npm pack`/`npm publish` 的同类保证，真打包路径
 * 不走它，所以这里不能省。 */
export function packPackage({ build = buildClient, execute = command } = {}) {
  build(execute);
  const directory = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), 'studymate-pack-'));
  // 注入的 `execute` 与默认实现走同一个 `packEntry`：npm 11 的数组、npm 12 的对象都认（#250）。
  const pack = packEntry(execute('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', directory]).stdout);
  validatePack(pack);
  const file = join(directory, pack.filename);
  const integrity = `sha512-${createHash('sha512').update(readFileSync(file)).digest('base64')}`;
  if (integrity !== pack.integrity) throw new Error('Packed tarball does not match npm integrity.');
  return { ...pack, file };
}

// Build from the prepared checkout: the builder sets the plugin manifest version
// from package.json and uses deterministic ZIP timestamps for safe CI retries.
export function buildReleasePlugin(version, execute = command) {
  const directory = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), 'studymate-openai-release-'));
  execute(process.execPath, ['bin/studymate.mjs', 'build-plugin', '--output', directory]);
  const manifest = jsonFile(join(directory, 'studymate', '.codex-plugin', 'plugin.json'));
  if (manifest.version !== version) throw new Error('Built plugin version differs from the prepared release.');
  const file = join(directory, OPENAI_ASSET);
  const bytes = readFileSync(file);
  if (bytes.length < 4 || bytes.readUInt32LE(0) !== 0x04034b50) throw new Error('Plugin build did not produce a ZIP archive.');
  return { name: OPENAI_ASSET, file, bytes, size: bytes.length,
    digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}` };
}

export function withInstallationNotes(body, version) {
  const installation = `${INSTALLATION_START}\n### 安装与更新\n\n` +
    `**DeepSeek Harness (DSH)**：\n\n\`\`\`sh\nnpx -y ${PACKAGE}@${version} install\n\`\`\`\n\n` +
    `首次安装与更新使用同一命令；更新沿用已有学习工作区。\n\n` +
    `**Codex / ChatGPT Work**：[下载同版本 OpenAI 插件 ZIP](https://github.com/${REPOSITORY}/releases/download/v${version}/${OPENAI_ASSET})。` +
    `首次安装时导入完整 ZIP；更新时下载 ZIP，在浏览器中打开已有插件的链接并上传新版本，随后新建任务。详细步骤见包内使用指南，学习数据保存在插件目录之外。\n${INSTALLATION_END}`;
  const start = body.indexOf(INSTALLATION_START);
  const end = body.indexOf(INSTALLATION_END);
  if (start < 0 && end < 0) return `${body.trim()}\n\n${installation}\n`;
  if (start < 0 || end < start) throw new Error('GitHub release installation notes have incomplete markers.');
  return body.slice(0, start) + installation + body.slice(end + INSTALLATION_END.length);
}

function stripInstallationNotes(body) {
  const start = body.indexOf(INSTALLATION_START);
  const end = body.indexOf(INSTALLATION_END);
  if (start < 0 || end < start) return body;
  return `${body.slice(0, start).trimEnd()}${body.slice(end + INSTALLATION_END.length)}`.trim();
}

/** Release 正文只放用户视角的 PR 分组摘要：`### 所有提交` 那一节与提交正文留在 CHANGELOG
 * （完整提交与逐条说明在 CHANGELOG 和「完整比较」里已有，Release 页不再复读一遍）。
 * 对已生成的正文再跑一次结果不变（重跑不会把页脚叠第二遍）；超长时先丢「维护与内部」，
 * 再退到只有版本标题与 CHANGELOG 链接。 */
export function githubReleaseBody(notes, version) {
  const url = `https://github.com/${REPOSITORY}`;
  const changelog = `[完整更新记录](${url}/blob/v${version}/CHANGELOG.md)`;
  const withoutInstall = stripInstallationNotes(notes);
  const compare = withoutInstall.match(/\[完整比较\]\([^)\n]+\)/)?.[0] ?? null;
  const footer = compare ? `${changelog} · ${compare}` : changelog;
  const commits = withoutInstall.indexOf('\n### 所有提交\n');
  let overview = (commits < 0 ? withoutInstall : withoutInstall.slice(0, commits))
    .replace(/\n*\[完整更新记录\]\([^)\n]+\)(?: · \[完整比较\]\([^)\n]+\))?\s*$/, '')
    .trim();
  if (!overview) overview = `## ${version}`;
  const base = `${overview}\n\n${footer}`;
  const body = withInstallationNotes(base, version);
  if (body.length <= GITHUB_RELEASE_BODY_LIMIT) return body;
  const notice = `本页因 GitHub 正文长度限制省略部分详情，请查看${changelog}。`;
  const maintenance = overview.search(/\n### 维护与内部\n/);
  const trimmed = maintenance < 0 ? overview : overview.slice(0, maintenance).trim();
  for (const summary of [trimmed, `## ${version}`]) {
    const candidate = withInstallationNotes(`${summary}\n\n${notice}`, version);
    if (candidate.length <= GITHUB_RELEASE_BODY_LIMIT) return candidate;
  }
  throw new Error('GitHub release installation information exceeds the body limit.');
}

export async function ensureGithubRelease(state, notes, request = github) {
  let release = await request(`/releases/tags/${state.tag}`, { missing: true });
  if (!release) {
    try {
      // make_latest 传 'false' 而不是 'legacy'：创建当下不预占 Latest（legacy 会按时间/semver 立刻标记），
      // Latest 只由附件校验通过后的 ensureReleaseLatest 设置，半成品 Release 不会带着 Latest 暴露在外。
      release = await request('/releases', { method: 'POST', body: {
        tag_name: state.tag, target_commitish: state.commit, name: state.tag, make_latest: 'false',
        body: githubReleaseBody(notes, state.version), draft: false, prerelease: false,
      } });
    } catch (error) {
      // GitHub 可能在建成 Release 之后才丢响应（2026-11-25 的 502：Release 已 published，
      // 工作流却按失败退出，ZIP 与 latest 都跟着丢）。按 tag 回读一次：建成了就当作已有
      // Release 继续走下面的校验；确实没建成再把原错误抛回去，别把 5xx 当「没建成」。
      // 回读本身也可能撞上同一次抖动：那时不能让它盖掉建 Release 的原始错误，两条都留在报错里。
      try {
        release = await request(`/releases/tags/${state.tag}`, { missing: true });
      } catch (lookupError) {
        const original = error instanceof Error ? error.message : String(error);
        const lookup = lookupError instanceof Error ? lookupError.message : String(lookupError);
        throw new Error(`GitHub ${state.tag} release creation failed (${original}); re-reading the release by tag also failed (${lookup}). Inspect the release before retrying.`);
      }
      if (!release) throw error;
    }
  }
  if (release.draft || release.prerelease || release.tag_name !== state.tag) {
    throw new Error(`GitHub ${state.tag} is not the expected stable release; inspect it before retrying.`);
  }
  const body = githubReleaseBody(release.body || notes, state.version);
  if (body !== release.body) {
    release = await request(`/releases/${release.id}`, { method: 'PATCH', body: { body } });
  }
  return release;
}

/** `v2.1.0` 与历史两位 tag `v0.1` 的统一比较；认不出的 tag 返回 `null`，交给调用方决定不比。 */
export function compareReleaseTags(left, right) {
  const parse = value => {
    const match = typeof value === 'string' ? RELEASE_TAG.exec(value) : null;
    return match ? [BigInt(match[1]), BigInt(match[2]), BigInt(match[3] || 0)] : null;
  };
  const a = parse(left), b = parse(right);
  if (!a || !b) return null;
  for (let index = 0; index < 3; index++) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return 0;
}

/** 发布成功不等于 latest 指对了：创建 Release 时不预占 Latest（`make_latest: 'false'`），
 * 要到附件校验通过后才在这里设；而设置与确认的响应同样可能丢。
 * 这里显式对账，并在当前 latest 比本次新时收手——重跑旧版本不能把更新的 Release 顶掉。
 * PATCH 报错时也按 `/releases/latest` 回读一次：丢了响应但服务端已生效就不必让重跑救场。 */
export async function ensureReleaseLatest(release, version, request = github) {
  const tag = `v${version}`;
  const latest = await request('/releases/latest', { missing: true });
  if (latest?.tag_name === tag) return { release, changed: false };
  if (latest && compareReleaseTags(latest.tag_name, tag) === 1) return { release, changed: false };
  let updated;
  try {
    updated = await request(`/releases/${release.id}`, { method: 'PATCH', body: { make_latest: 'true' } });
  } catch (error) {
    let confirmed;
    try {
      confirmed = await request('/releases/latest', { missing: true });
    } catch (lookupError) {
      const original = error instanceof Error ? error.message : String(error);
      const lookup = lookupError instanceof Error ? lookupError.message : String(lookupError);
      throw new Error(`GitHub release ${tag} latest update failed (${original}); re-reading /releases/latest also failed (${lookup}). Inspect the release before retrying.`);
    }
    if (confirmed?.tag_name === tag) return { release, changed: true };
    throw error;
  }
  const confirmed = await request('/releases/latest', { missing: true });
  if (confirmed?.tag_name !== tag) {
    throw new Error(`GitHub release ${tag} is not the repository latest after the update; check the release's latest setting before retrying.`);
  }
  return { release: updated, changed: true };
}

async function matchingReleaseAsset(release, name, request) {
  let found = null;
  for (let page = 1; ; page++) {
    const assets = await request(`/releases/${release.id}/assets?per_page=100&page=${page}`);
    for (const asset of assets) {
      if (asset.name !== name) continue;
      if (found) throw new Error(`Multiple GitHub assets named ${name}; inspect the release before retrying.`);
      found = asset;
    }
    if (assets.length < 100) return found;
  }
}

async function verifyReleaseAsset(asset, local, transfer) {
  if (asset.state !== 'uploaded') {
    throw new Error(`GitHub asset ${local.name} has incomplete state '${asset.state}'. Inspect the failed upload before retrying; no asset was deleted or overwritten.`);
  }
  if (asset.size !== local.size) throw new Error(`GitHub asset ${local.name} already exists with different contents (size). Refusing to overwrite it.`);
  let digest = asset.digest;
  if (!/^sha256:[0-9a-f]{64}$/i.test(digest || '')) {
    // Older assets may not have a server digest. Download via the authenticated
    // API endpoint rather than trusting an arbitrary browser_download_url.
    if (!Number.isSafeInteger(asset.id) || asset.id < 1) throw new Error('Invalid GitHub asset identity.');
    const response = await transfer(`https://api.github.com/repos/${REPOSITORY}/releases/assets/${asset.id}`, {
      headers: { Authorization: `Bearer ${process.env.GH_TOKEN}`, Accept: 'application/octet-stream', 'X-GitHub-Api-Version': '2022-11-28' },
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) throw new Error(`Cannot verify existing GitHub asset ${local.name}: HTTP ${response.status}.`);
    const bytes = Buffer.from(await response.arrayBuffer());
    digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  }
  if (digest.toLowerCase() !== local.digest.toLowerCase()) {
    throw new Error(`GitHub asset ${local.name} already exists with different contents (SHA256). Refusing to overwrite it.`);
  }
}

/** Upload immutable release content or verify it on retry; never replace assets.
 * GitHub's raw upload, SHA256 digest and starter-state behavior are documented at
 * https://docs.github.com/en/rest/releases/assets#upload-a-release-asset
 */
export async function ensureReleaseAsset(release, local, { request = github, transfer = fetch } = {}) {
  if (!Number.isSafeInteger(release.id) || release.id < 1) throw new Error('Invalid GitHub release identity.');
  const existing = await matchingReleaseAsset(release, local.name, request);
  if (existing) {
    await verifyReleaseAsset(existing, local, transfer);
    return { asset: existing, skipped: true };
  }
  const upload = new URL((release.upload_url || '').replace(/\{[^}]*\}$/, ''));
  if (upload.origin !== 'https://uploads.github.com' || upload.username || upload.password ||
      upload.pathname !== `/repos/${REPOSITORY}/releases/${release.id}/assets`) {
    throw new Error('Unexpected GitHub upload URL; refusing to send release credentials.');
  }
  upload.search = '';
  upload.hash = '';
  upload.searchParams.set('name', local.name);
  let asset;
  try {
    const response = await transfer(upload.href, {
      method: 'POST', headers: { Authorization: `Bearer ${process.env.GH_TOKEN}`, Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/zip', 'Content-Length': String(local.size) },
      body: local.bytes, redirect: 'error', signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status} ${await response.text()}`);
    asset = await response.json();
  } catch (error) {
    // A lost response or a duplicate-upload race can follow a successful upload.
    // Reconcile once by reading remote state, without deleting or retrying POST.
    const recovered = await matchingReleaseAsset(release, local.name, request);
    if (recovered) {
      await verifyReleaseAsset(recovered, local, transfer);
      return { asset: recovered, skipped: true, recovered: true };
    }
    throw new Error(`GitHub upload ${local.name} could not be verified: ${error.message}. Re-run this workflow after inspecting the release.`);
  }
  if (asset.name !== local.name) throw new Error(`GitHub returned an unexpected uploaded asset name: ${asset.name}.`);
  await verifyReleaseAsset(asset, local, transfer);
  return { asset, skipped: false };
}

async function prepare() {
  requireWorkflow();
  if (git(['status', '--porcelain'])) throw new Error('Release checkout must be clean.');
  git(['fetch', 'origin', 'main', '--tags']);
  const plan = releasePlan(process.cwd(), process.env.GITHUB_SHA, process.env.RELEASE_BUMP);
  if (plan.retry) {
    if (optionalGit(['merge-base', '--is-ancestor', plan.commit, 'origin/main']) === null) throw new Error('Existing release commit is not on origin/main.');
    git(['checkout', '--detach', plan.commit]);
  } else {
    if (git(['rev-parse', 'origin/main']) !== plan.source) throw new Error('main advanced during checks. Start a new release from the latest main.');
    git(['checkout', '--detach', plan.source]);
    const pulls = await mergedPullRequests(plan.commits);
    const notes = releaseNotes({ ...plan, pulls, date: new Date().toISOString().slice(0, 10) });
    const previous = existsSync('CHANGELOG.md') ? readFileSync('CHANGELOG.md', 'utf8') : '';
    writeFileSync('CHANGELOG.md', addChangelog(previous, plan.version, notes));
    const files = ['package.json', 'CHANGELOG.md'];
    const pkg = jsonFile('package.json');
    pkg.version = plan.version;
    writeJson('package.json', pkg);
    for (const file of ['package-lock.json', 'npm-shrinkwrap.json']) {
      if (!existsSync(file)) continue;
      const lock = jsonFile(file);
      lock.version = plan.version;
      if (lock.packages?.['']) lock.packages[''].version = plan.version;
      writeJson(file, lock);
      files.push(file);
    }
    packPackage(); // Refuse an incomplete or private tarball before creating refs.
    git(['add', '--', ...files]);
    const identity = ['-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com'];
    git([...identity, 'commit', '-m', `chore(release): ${plan.tag}`]);
    const { commits, retry, ...metadata } = plan;
    const messageFile = join(process.env.RUNNER_TEMP || tmpdir(), 'studymate-tag-message.txt');
    writeFileSync(messageFile, `${TAG_MARKER}${JSON.stringify(metadata)}\n`);
    git([...identity, 'tag', '-a', plan.tag, '-F', messageFile]);
    // A concurrent main update or branch protection rejects both refs; never force.
    git(['push', '--atomic', 'origin', 'HEAD:refs/heads/main', `refs/tags/${plan.tag}`]);
    plan.commit = git(['rev-parse', 'HEAD']);
  }
  writeJson(STATE(), { version: plan.version, tag: plan.tag, commit: plan.commit, source: plan.source });
  summary(`Prepared **${plan.tag}** at \`${plan.commit}\`${plan.retry ? ' (resuming an existing release)' : ''}.`);
}

export async function registryVersion(version, request = fetch) {
  const url = `${REGISTRY}${encodeURIComponent(PACKAGE)}/${encodeURIComponent(version)}`;
  const response = await request(url, {
    headers: { 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`npm registry returned HTTP ${response.status} for ${url}; publication status is unknown.`);
  return response.json();
}

export function verifyPublished(remote, pack) {
  if (remote.name !== PACKAGE || remote.version !== pack.version || remote.dist?.integrity !== pack.integrity) {
    throw new Error(`${PACKAGE}@${pack.version} already exists with different contents. It cannot be overwritten.`);
  }
}

/** npm 对大包是异步入库：CLI 打出 `Your package is being processed...` 就返回了。
 * 窗口默认 30 分钟——绝大多数发布一分钟内就可见，30 分钟覆盖慢的那些；
 * force-majeure 的迟到（2026-10-15 那次 8.1 MB 的包迟到约 55 分钟）靠重跑补齐，
 * 重跑不会重复发包。`RELEASE_NPM_WAIT_SECONDS` 覆盖总时长，上限是 workflow 的 job 超时。
 */
export function publishWaitSeconds() {
  const seconds = Number(process.env.RELEASE_NPM_WAIT_SECONDS ?? 1800);
  if (!Number.isFinite(seconds) || seconds < 0) throw new Error('RELEASE_NPM_WAIT_SECONDS must be a non-negative number of seconds.');
  return seconds;
}

/** 等 npm registry 出现某个版本；窗口内没出现返回 remote: null，由调用方决定怎么报。
 * 节奏从密到疏：多数发布一分钟内可见，少数慢的走 15/30 秒轮询，把请求数压下来。
 */
export async function waitForPublished(version, { request = fetch, totalMs = publishWaitSeconds() * 1000, sleep, now = Date.now } = {}) {
  const wait = sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const started = now();
  let attempts = 0;
  for (;;) {
    attempts++;
    const remote = await registryVersion(version, request);
    const elapsed = now() - started;
    if (remote) return { remote, attempts, elapsed };
    const pause = attempts <= 30 ? 5000 : attempts <= 60 ? 10_000 : attempts <= 180 ? 15_000 : 30_000;
    if (elapsed + pause > totalMs) return { remote: null, attempts, elapsed };
    await wait(pause);
  }
}

/** 发布已发出、registry 里却还没出现时的现场说明：包可能仍在 npm 队列里。 */
export function publicationPending(version, { status, attempts, elapsed }) {
  return `${PACKAGE}@${version} 在 ${Math.round(elapsed / 1000)} 秒（${attempts} 次查询）内没有出现在 registry 上（npm publish 退出码 ${status}）。`
    + `npm 对大包是异步入库，这个版本可能仍在 npm 队列里：先看 ${REGISTRY}${PACKAGE}/${version}，出现了就重跑本任务补齐 Release 与 ZIP；`
    + '确实没有再用 `RELEASE_NPM_WAIT_SECONDS` 加长等待窗口重跑。';
}

export function verifyPublishOrder(version, latest) {
  if (!latest) return;
  if (!VERSION.test(latest.version)) throw new Error('npm latest is not a stable version; inspect dist-tags before publishing.');
  const current = version.split('.').map(BigInt);
  const previous = latest.version.split('.').map(BigInt);
  const difference = current.map((value, i) => value - previous[i]).find(value => value !== 0n);
  if (difference < 0n) throw new Error(`npm latest is already ${latest.version}; refusing to replace it with older ${version}.`);
}

async function publish() {
  requireWorkflow();
  const state = jsonFile(STATE());
  if (state.source !== process.env.GITHUB_SHA || git(['rev-parse', 'HEAD']) !== state.commit || git(['rev-parse', `${state.tag}^{commit}`]) !== state.commit) {
    throw new Error('Release state, checkout and tag do not agree.');
  }
  // 导出泄漏守卫（#82 / F11）：现造一份工作区跑一遍真导出，产物里漏进 Node 专用东西就不发布。
  // 用夹具 React（scripts/tests/fixtures/export_workspace.mjs），所以发布机上不需要装 React。
  // 放在插件构建与 npm 发布**之前**：一条泄漏就该拦住整次发布。
  const { exportGuardRun } = await import('./export_guard.mjs');
  const guard = await exportGuardRun({});
  if (!guard.ok) {
    const problems = [
      ...guard.violations.map(violation => `${violation.path}:${violation.line} [${violation.rule}] ${violation.what}`),
      ...guard.problems,
    ];
    throw new Error(`导出泄漏守卫失败（${problems.length} 条）：${problems.join('；')}。`
      + '修掉导出器再发布；本地用 `npm run guard:export` 复现。');
  }
  // A plugin build failure must happen before the immutable npm publication.
  const plugin = buildReleasePlugin(state.version);
  // packPackage 会先重新构建客户端产物；prepare 里那次只是前哨（版本 commit/tag 之前就拦下坏包）。
  const pack = packPackage();
  if (pack.version !== state.version) throw new Error('Packed version differs from the prepared release.');
  let remote = await registryVersion(pack.version);
  if (!remote) {
    verifyPublishOrder(pack.version, await registryVersion('latest'));
    const result = command('npm', ['publish', pack.file, '--access', 'public', '--provenance', '--ignore-scripts', '--registry', REGISTRY], { allowFailure: true });
    process.stdout.write(result.stdout || '');
    process.stderr.write(result.stderr || '');
    // npm 异步处理已受理的发布，丢响应也可能发生在一次成功的不可变发布之后；两者都靠轮询收尾。
    const waited = await waitForPublished(pack.version);
    remote = waited.remote;
    if (!remote) throw new Error(publicationPending(pack.version, { ...waited, status: result.status }));
  }
  verifyPublished(remote, pack);
  const notes = notesFromChangelog(readFileSync('CHANGELOG.md', 'utf8'), state.version);
  const release = await ensureGithubRelease(state, notes);
  const uploaded = await ensureReleaseAsset(release, plugin);
  // latest 放在附件之后：创建 Release 时 make_latest: 'false' 不预占 Latest，
  // 走到这里说明 ZIP 已校验通过，才把 Latest 设上。
  await ensureReleaseLatest(release, state.version);
  summary(`Published [${PACKAGE}@${state.version}](https://www.npmjs.com/package/${PACKAGE}/v/${state.version}) and [${state.tag}](https://github.com/${REPOSITORY}/releases/tag/${state.tag}) with [${OPENAI_ASSET}](https://github.com/${REPOSITORY}/releases/download/${state.tag}/${OPENAI_ASSET})${uploaded.skipped ? ' (verified existing ZIP)' : ''}. ZIP SHA256: \`${plugin.digest.slice('sha256:'.length)}\`.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv[2] === 'prepare') await prepare();
    else if (process.argv[2] === 'publish') await publish();
    else throw new Error('Usage: node scripts/release/release.mjs prepare|publish (GitHub Actions only)');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
