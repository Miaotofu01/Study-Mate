/* ─────────────────────────────────────────────────────────────────────────
   StudyMate · 导出域 —— React 从哪来（导出页的冻结模块表要真 React）

   为什么导出要自带 React：阅读端（`lib/client.js`）是**浏览器里的 React 组件**，在 DSH 里
   由宿主的冻结模块表喂给它 `react` 一个键。导出的离线页面没有宿主，也没有网（`file://`），
   所以那一份 React 必须跟着产物走。**这不是给 client.js 打包**：它一个字节都不改（原样拷进
   导出目录），这里解析的只是它运行时依赖的那几个第三方 CJS 构建。

   解析顺序（先命中先用，全部命中不了就抛一句能照着做的话）：
     1. `STUDYMATE_REACT_DIR` —— 显式指定（CI / 测试 / 想换一份 React 的机器）；
     2. **随包的那份** —— `lib/export/react-dist/**`，本包自己带的五份 production 构建
        （导出页要的四份 + 阅读端 JSX 构建要的 `react/jsx-runtime`：Antigravity Sidecar 的
        vendor 也按这同一份清单取，少一份它就只能退到别的候选），
        装完就有，不赌机器上装没装过（#350）。随包发第三方 dist 的先例见 `lib/katex/README.md`；
     3. 本包自己的 `node_modules` —— `npm i -D react react-dom` 之后就走这一条；
     4. `NODE_PATH` 里的目录；
     5. `npm root -g` —— 本仓库既有的口径（`scripts/tests/fixtures/reading_position_fixture.mjs`
        也按全局 npm 解析 React，浏览器套件一直这么跑）；
     6. `$DSH_HOME/profiles/<profile>/node_modules` —— 宿主 profile 里如果装了一份，就近用。

   为什么随包排第二、而不是排最后：正常安装下第 1 条不设、第 2 条必中，于是**一次 existsSync
   就结束**，不必为了找 React 去 spawn 一个 `npm`。而 Windows 上 npm 的真身是 `npm.cmd`，
   裸调 `spawnSync('npm', …)` 必然 ENOENT 并被吞成「没装」——#350 报的就是这条。排在后面的
   几条保留给「随包那份被裁掉 / 损坏」的机器；显式配置仍然优先级最高。

   取的都是 **production** 构建：交给页面的东西少一层 dev 专用分支（dev 分支会额外碰
   `console`、`performance` 之类，离线页面不需要）。版本号进产物清单（`export.json`），
   换一份 React 能一眼看出是哪一份；随包那份的版本写在 `REACT_VERSION`（套件拿它跟三份构建
   里自报的版本对一遍——`scheduler.production.js` 里没有版本串，别拿它断言）。
   ───────────────────────────────────────────────────────────────────────── */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { dshHome } from '../workspace.ts';

/** 随包那份 React 的版本（`lib/export/react-dist/**` 里的三份构建与它一致）。 */
export const REACT_VERSION = '19.3.1';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * 随包的那五份 production 构建（`react/jsx-runtime` 是给阅读端构建与 Antigravity Sidecar
 * 用的：客户端按 `jsx: 'automatic'` 构建，模块表要 `react/jsx-runtime` 这个键；导出页只搬
 * 其中四份，但随包这一个根必须五份齐全——否则 Sidecar 的 vendor 会缺第五份）。
 * npm 打包会**忽略 `node_modules`**，所以这里是平铺的包目录
 * （`react/cjs/…` 而不是 `node_modules/react/cjs/…`），`package.json` 的 `files` 收 `lib/**` 就够。
 */
export const REACT_DIST_DIR = path.join(HERE, 'react-dist');

/** 要解析的第三方构建，以及它们在包内的相对路径（诊断与 `third_party.upstream` 共用）。 */
export type ReactBuildKey = 'react' | 'reactJsxRuntime' | 'reactDomCore' | 'reactDom' | 'scheduler';

const BUILD_KEYS: readonly ReactBuildKey[] = ['react', 'reactJsxRuntime', 'reactDomCore', 'reactDom', 'scheduler'];

const BUILT_FILES: Record<ReactBuildKey, string> = {
  react: 'react/cjs/react.production.js',
  reactJsxRuntime: 'react/cjs/react-jsx-runtime.production.js',
  reactDomCore: 'react-dom/cjs/react-dom.production.js',
  reactDom: 'react-dom/cjs/react-dom-client.production.js',
  scheduler: 'scheduler/cjs/scheduler.production.js',
};

type ResolveFrom = (from: NodeJS.Require) => string;

/** 包根目录用 `require.resolve('<包>/package.json')` 定位：pnpm / 嵌套布局下也准。 */
function packageFile(pkg: string, ...tail: string[]): ResolveFrom {
  return (from) => path.join(path.dirname(from.resolve(`${pkg}/package.json`)), ...tail);
}

/**
 * scheduler 是 react-dom 的依赖，但落到磁盘哪一层取决于装法：npm 与 pnpm 的默认（public-hoist）
 * 都把它提升到**顶层** node_modules，react-dom/node_modules 下通常没有；只有嵌套布局才有自己
 * 的一份。所以别手拼 `react-dom/node_modules/scheduler/...`（那样扁平安装必然被当成缺件），
 * 而是从 react-dom 包根出发 require 解析，让 Node 自己先看 react-dom/node_modules、再上溯到
 * 顶层——两种布局都能命中。
 */
function schedulerFile(from: NodeJS.Require): string {
  const reactDomDir = path.dirname(from.resolve('react-dom/package.json'));
  const fromReactDom = createRequire(path.join(reactDomDir, 'noop.cjs'));
  return path.join(path.dirname(fromReactDom.resolve('scheduler/package.json')), 'cjs', 'scheduler.production.js');
}

/** 五个要解析的第三方构建（导出页只搬四份；`reactJsxRuntime` 给 Sidecar 阅读端）。 */
const FILES: Record<ReactBuildKey, ResolveFrom> = {
  react: packageFile('react', 'cjs', 'react.production.js'),
  reactJsxRuntime: packageFile('react', 'cjs', 'react-jsx-runtime.production.js'),
  reactDomCore: packageFile('react-dom', 'cjs', 'react-dom.production.js'),
  reactDom: packageFile('react-dom', 'cjs', 'react-dom-client.production.js'),
  scheduler: schedulerFile,
};

export interface ReactSources {
  /** 从哪个根解析出来的（诊断用；**不进产物**）。 */
  root: string;
  /** 命中的候选是怎么来的（`$STUDYMATE_REACT_DIR` / `随包` / `npm root -g` …）。 */
  source: string;
  version: string;
  react: string;
  /** `react/jsx-runtime` 的 production 构建（Sidecar 阅读端 vendor 的第五份）。 */
  reactJsxRuntime: string;
  reactDom: string;
  reactDomCore: string;
  scheduler: string;
  /**
   * 产物清单里的 `upstream`：**包内相对路径**（`react/cjs/react.production.js`、
   * `lib/export/react-dist/react/cjs/react.production.js` 这种），绝不含机器路径。
   * 以前这条是在 `plan.ts` 里从绝对路径切 `node_modules` 得来的；随包路径里没有
   * `node_modules`，照旧切法会把机器的绝对路径写进清单（泄漏守卫会红）。
   */
  upstream: Record<ReactBuildKey, string>;
}

export class ReactMissingError extends Error {
  readonly code = 'EXPORT_REACT_MISSING';
  /** 试过的候选：`<根>（<来源>）：<失败原因>`（诊断用）。 */
  readonly tried: readonly string[];
  constructor(tried: readonly string[]) {
    super('[EXPORT_REACT_MISSING] 导出要一份 React（离线页面跑的就是阅读端本体，它是 React 组件），'
      + '这台机器上没找到 react / react-dom 的 production 构建。'
      + '本包自带的那份（lib/export/react-dist）也没命中，通常是安装被裁过或坏了——重装 @yunmiao/studymate 最省事。'
      + '也可以任选一条：在仓库里 `npm i -D react react-dom`（或 `npm i -g react react-dom`）、'
      + '或设 STUDYMATE_REACT_DIR=<装着 react 的目录>。'
      + `试过的位置：${tried.length === 0 ? '（一个候选都没有）' : tried.join('；')}`);
    this.name = 'ReactMissingError';
    this.tried = tried;
  }
}

export interface ResolveReactOptions {
  env?: NodeJS.ProcessEnv;
  /** 关掉「问 `npm root -g`」那一跳（要起子进程；测试与无 npm 的环境用得上）。 */
  probeGlobal?: boolean;
  /** 额外候选根（测试注入；排在显式环境变量之后）。 */
  roots?: readonly string[];
  /** 包自己的 `node_modules`（默认取安装位置）；传 `null` 关掉这一跳（测试要造「一个都没有」）。 */
  packageRoot?: string | null;
  /** 关掉「随包的那份」（默认开）。测试要造「一个候选都没有」时用。 */
  bundled?: boolean;
  /** 随包目录（测试注入；默认 `lib/export/react-dist`）。 */
  reactDistDir?: string;
}

/**
 * 一个候选：`require` 从 `root` 出发解析包名，或者直接读随包目录里的固定相对路径。
 * `root` 为 `null` 表示这一跳连目录都没拿到（`npm root -g` 起不来），`reason` 记原因。
 */
export interface ReactCandidate {
  root: string | null;
  source: string;
  probe: 'require' | 'bundled';
  reason?: string;
}

type Attempt =
  | { ok: true; version: string; files: Record<ReactBuildKey, string>; upstream: Record<ReactBuildKey, string> }
  | { ok: false; reason: string };

/** 从绝对路径里取「包内相对标签」：`…/node_modules/react/cjs/x.js` → `react/cjs/x.js`。 */
function upstreamLabel(file: string, root: string): string {
  const marker = `${path.sep}node_modules${path.sep}`;
  const at = file.lastIndexOf(marker);
  const relative = at >= 0 ? file.slice(at + marker.length) : path.relative(root, file);
  return relative.split(path.sep).join('/');
}

/** 一个候选根：`require` 从它出发解析包名。 */
function resolveIn(root: string): Attempt {
  let from: NodeJS.Require;
  try {
    from = createRequire(path.join(root, 'noop.cjs'));
  } catch (error) {
    return { ok: false, reason: `根目录不可用（${reasonOf(error)}）` };
  }
  const files = {} as Record<ReactBuildKey, string>;
  for (const key of BUILD_KEYS) {
    let file: string;
    try {
      file = FILES[key](from);
    } catch {
      return { ok: false, reason: `没装 ${BUILT_FILES[key].split('/')[0]}` };
    }
    if (!fs.existsSync(file)) return { ok: false, reason: `缺 ${BUILT_FILES[key]}` };
    files[key] = file;
  }
  let version = '';
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(from.resolve('react/package.json')), 'package.json'), 'utf8'));
    version = typeof pkg.version === 'string' ? pkg.version : '';
  } catch {
    // 版本读不到不算缺件：五份构建齐了就能用，只是清单里版本号空着。
  }
  return {
    ok: true,
    version,
    files,
    upstream: Object.fromEntries(BUILD_KEYS.map((key) => [key, upstreamLabel(files[key], root)])) as Record<ReactBuildKey, string>,
  };
}

/** 随包目录：按固定相对路径读（不走 `require`，那里没有 `node_modules`）。 */
function resolveBundled(root: string): Attempt {
  const files = {} as Record<ReactBuildKey, string>;
  for (const key of BUILD_KEYS) {
    const file = path.join(root, ...BUILT_FILES[key].split('/'));
    if (!fs.existsSync(file)) return { ok: false, reason: `缺 ${BUILT_FILES[key]}` };
    files[key] = file;
  }
  const upstream = Object.fromEntries(BUILD_KEYS.map((key) => [key, `lib/export/react-dist/${BUILT_FILES[key]}`])) as Record<ReactBuildKey, string>;
  return { ok: true, version: REACT_VERSION, files, upstream };
}

function reasonOf(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) return String((error as { code?: unknown }).code);
  return error instanceof Error ? error.message : String(error);
}

/**
 * `npm root -g`：拿不到（没装 npm、npm 挂了）就当这一跳没有，不是错误——但要把原因留住。
 *
 * Windows 上 npm 的真身是 `npm.cmd`：裸 `spawnSync('npm', …)` 会 ENOENT（不是装没装 React 的
 * 问题），所以 ENOENT 时用 `npm.cmd` + `shell: true` 再试一次。`shell: true` 只包住**固定**
 * 的两个参数，不拼任何用户输入。
 */
function globalNpmRoot(env: NodeJS.ProcessEnv): { root: string | null; reason: string } {
  const run = (command: string, shell = false) => spawnSync(command, ['root', '-g'], {
    encoding: 'utf8', windowsHide: true, env, timeout: 15_000, ...shell ? { shell: true } : {},
  });
  let probe = run('npm');
  if (probe.error && reasonOf(probe.error) === 'ENOENT' && process.platform === 'win32') {
    probe = run('npm.cmd', true);
  }
  if (probe.error) return { root: null, reason: `npm 起不来（${reasonOf(probe.error)}）` };
  if (probe.status !== 0) {
    const stderr = String(probe.stderr || '').trim().split(/\r?\n/)[0];
    return { root: null, reason: `npm root -g 退出码 ${String(probe.status)}${stderr ? `：${stderr}` : ''}` };
  }
  const value = String(probe.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop();
  return value ? { root: value, reason: '' } : { root: null, reason: 'npm root -g 没有输出目录' };
}

/** `$DSH_HOME/profiles/<profile>/node_modules`：宿主 profile 里装过就用现成的。 */
function profileRoots(env: NodeJS.ProcessEnv): { root: string; source: string }[] {
  const home = env.DSH_HOME || dshHome();
  const profiles = path.join(home, 'profiles');
  let names: string[];
  try {
    names = fs.readdirSync(profiles, { withFileTypes: true })
      .filter((entry) => entry.isDirectory()
        // 真实布局里 `profiles/` 下还有一个 `node_modules/`（pnpm 的共享区）——它不是 profile
        && entry.name !== 'node_modules' && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
  return names.map((name) => ({
    root: path.join(profiles, name, 'node_modules'),
    source: `$DSH_HOME/profiles/${name}/node_modules`,
  }));
}

/** 候选清单（顺序就是解析顺序）。导出与排障都可以先看它；`root: null` 的那条只带原因。 */
export function reactCandidates(options: ResolveReactOptions = {}): ReactCandidate[] {
  const env = options.env ?? process.env;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const packageRoot = path.resolve(here, '..', '..');
  const candidates: ReactCandidate[] = [];
  const add = (root: string | null | undefined, source: string, probe: 'require' | 'bundled', reason?: string): void => {
    if (!root && !reason) return;
    if (candidates.some((candidate) => candidate.probe === probe && candidate.root === (root ?? null))) return;
    candidates.push({ root: root ?? null, source, probe, ...reason ? { reason } : {} });
  };
  add(env.STUDYMATE_REACT_DIR, '$STUDYMATE_REACT_DIR', 'require');
  for (const root of options.roots ?? []) add(root, '（调用方给的候选根）', 'require');
  if (options.bundled !== false) add(options.reactDistDir ?? REACT_DIST_DIR, '随包', 'bundled');
  if (options.packageRoot !== null) add(options.packageRoot ?? path.join(packageRoot, 'node_modules'), '包自己的 node_modules', 'require');
  for (const entry of String(env.NODE_PATH || '').split(path.delimiter).filter(Boolean)) add(entry, '$NODE_PATH', 'require');
  if (options.probeGlobal !== false) {
    const global = globalNpmRoot(env);
    add(global.root, 'npm root -g', 'require', global.reason);
  }
  for (const profile of profileRoots(env)) add(profile.root, profile.source, 'require');
  return candidates;
}

/**
 * 找到一份能搬进导出目录的 React。
 * @throws ReactMissingError 一个候选都没命中（消息里带每个候选的失败原因与可操作的出路）。
 */
export function resolveReact(options: ResolveReactOptions = {}): ReactSources {
  const candidates = reactCandidates(options);
  const tried: string[] = [];
  for (const candidate of candidates) {
    if (candidate.root === null) {
      tried.push(`${candidate.source}：${candidate.reason ?? '没拿到目录'}`);
      continue;
    }
    const attempt = candidate.probe === 'bundled' ? resolveBundled(candidate.root) : resolveIn(candidate.root);
    if (attempt.ok) {
      return {
        root: candidate.root,
        source: candidate.source,
        version: attempt.version,
        ...attempt.files,
        upstream: attempt.upstream,
      };
    }
    tried.push(`${candidate.root}（${candidate.source}）：${attempt.reason}`);
  }
  throw new ReactMissingError(tried);
}
