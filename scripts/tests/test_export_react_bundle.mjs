/* 导出（`lib/export/react.ts`）· **随包的那份 React**（#350）
   ────────────────────────────────────────────────────────────────────────
   导出的离线页面跑的是阅读端本体（`lib/client.js`，一个 React 组件），所以产物必须自带一份
   React。以前是「在机器上找一份」：全局 npm、宿主 profile、仓库 devDependencies 挨个试——一台
   只装了 StudyMate 的机器一条都命中不了。现在 `lib/export/react-dist/**` 随包发（与 KaTeX 同一
   条先例），这张套件钉住三件事：

     · 随包的五份 production 构建真的在盘上（导出页搬四份，Sidecar 阅读端 vendor 还要
       `react/jsx-runtime` 这第五份），版本与 `REACT_VERSION` 对得上；
     · 空环境（没设 `STUDYMATE_REACT_DIR`、没有 profile、不 spawn npm）直接命中「随包」，
       且 `third_party.upstream` 是包内相对路径——不许把机器路径写进产物清单；
     · 显式 `STUDYMATE_REACT_DIR` 仍然优先，套件与「想换一份 React」的机器不受影响；
     · 随包那份缺件时不是静默失败：候选跳过、原因写进 `ReactMissingError.tried`。

   真渲染（`file://` 下点开页面）在 `scripts/tests/browser/export_file_test.mjs`，用真 React 跑。
   ───────────────────────────────────────────────────────────────────────── */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { resolveReact, reactCandidates, ReactMissingError, REACT_VERSION, REACT_DIST_DIR } from '../../lib/export/react.ts';
import { planExport, runExport } from '../../lib/export/index.ts';
import { tempDir } from './fixtures/tools.mjs';
import { removeFile } from './fixtures/fs-rm.mjs';
import { writeExportWorkspace, fakeReactRoot } from './fixtures/export_workspace.mjs';

/** 五份构建在包内的相对路径（与 `react.ts` 的 `BUILT_FILES` 同形，独立抄一份来对账）。 */
const BUILDS = {
  react: 'react/cjs/react.production.js',
  reactJsxRuntime: 'react/cjs/react-jsx-runtime.production.js',
  reactDomCore: 'react-dom/cjs/react-dom.production.js',
  reactDom: 'react-dom/cjs/react-dom-client.production.js',
  scheduler: 'scheduler/cjs/scheduler.production.js',
};

/** 一个「什么都没有」的环境：没有显式根、没有 profile、不 spawn npm、关掉包自己的 node_modules。 */
function emptyEnv(t) {
  const home = path.join(tempDir(t, 'studymate-react-home-'), '空 home');
  fs.mkdirSync(home, { recursive: true });
  return { env: { DSH_HOME: home }, probeGlobal: false, roots: [], packageRoot: null };
}

test('随包的五份 production 构建都在，版本与 REACT_VERSION 对得上', () => {
  for (const [key, relative] of Object.entries(BUILDS)) {
    const file = path.join(REACT_DIST_DIR, relative);
    assert.ok(fs.existsSync(file), `随包少了 ${key}：${relative}`);
    assert.ok(fs.statSync(file).size > 0, `${relative} 是空文件`);
  }
  // 三份构建里都印着版本号；scheduler 的 production 文件里没有版本串（实测），别拿它断言。
  for (const relative of [BUILDS.react, BUILDS.reactDomCore, BUILDS.reactDom]) {
    assert.ok(fs.readFileSync(path.join(REACT_DIST_DIR, relative), 'utf8').includes(REACT_VERSION),
      `${relative} 里找不到 ${REACT_VERSION}：随包那份与 REACT_VERSION 不是同一版`);
  }
  assert.ok(fs.existsSync(path.join(REACT_DIST_DIR, 'LICENSE')), '许可要随副本分发（MIT）');
});

test('空环境里命中「随包」，upstream 是包内相对路径、不含机器路径', (t) => {
  const react = resolveReact(emptyEnv(t));
  assert.equal(react.source, '随包', `空环境该落到随包那份（实际：${react.source}）`);
  assert.equal(react.version, REACT_VERSION);
  for (const [key, relative] of Object.entries(BUILDS)) {
    assert.equal(react[key], path.join(REACT_DIST_DIR, relative), `${key} 不是随包那份`);
    assert.equal(react.upstream[key], `lib/export/react-dist/${relative}`,
      `${key} 的 upstream 要记包内相对路径`);
  }
  for (const value of Object.values(react.upstream)) {
    assert.ok(!path.isAbsolute(value), `upstream 不许是绝对路径：${value}`);
    assert.ok(!value.includes('..'), `upstream 不许跳出包：${value}`);
    assert.ok(!value.includes('\\'), `upstream 统一用 /：${value}`);
  }
});

test('显式 $STUDYMATE_REACT_DIR 仍然最优先，随包排第二', (t) => {
  const root = tempDir(t, 'studymate-react-order-');
  const explicit = fakeReactRoot(root);
  const react = resolveReact({ env: { STUDYMATE_REACT_DIR: explicit }, probeGlobal: false, roots: [] });
  assert.equal(react.source, '$STUDYMATE_REACT_DIR', '显式配置要压过随包');
  assert.equal(react.version, '0.0.0-fixture');
  assert.equal(react.react, path.join(explicit, 'node_modules', 'react', 'cjs', 'react.production.js'));

  const candidates = reactCandidates({ env: { STUDYMATE_REACT_DIR: explicit }, probeGlobal: false, roots: [] });
  assert.equal(candidates[0].source, '$STUDYMATE_REACT_DIR');
  assert.equal(candidates[1].source, '随包', `随包该紧跟在显式配置后面（实际：${candidates.map((c) => c.source).join(' → ')}）`);
});

test('随包缺一份：候选跳过、原因写进 tried，不许静默落到别处', (t) => {
  const root = tempDir(t, 'studymate-react-gap-');
  const broken = path.join(root, 'broken-react-dist');
  fs.cpSync(REACT_DIST_DIR, broken, { recursive: true });
  // 单文件删除走 fixtures/fs-rm：`fs.rmSync(文件)` 在非 ASCII 路径上返回成功、文件还在。
  removeFile(path.join(broken, BUILDS.reactDom));
  const options = { ...emptyEnv(t), reactDistDir: broken };
  assert.throws(() => resolveReact(options), (error) => {
    assert.ok(error instanceof ReactMissingError);
    assert.ok(error.tried.some((line) => line.includes('随包') && line.includes(`缺 ${BUILDS.reactDom}`)),
      `tried 里要说清随包缺哪份（实际：${error.tried.join('；')}）`);
    assert.match(error.message, /重装 @yunmiao\/studymate/, '要给一条能照着做的出路');
    return true;
  });

  // 第五份（jsx-runtime）是 Sidecar 阅读端 vendor 要的那份：缺它同样整条候选跳过。
  const noJsx = path.join(root, 'broken-react-dist-jsx');
  fs.cpSync(REACT_DIST_DIR, noJsx, { recursive: true });
  removeFile(path.join(noJsx, BUILDS.reactJsxRuntime));
  assert.throws(() => resolveReact({ ...emptyEnv(t), reactDistDir: noJsx }), (error) => {
    assert.ok(error instanceof ReactMissingError);
    assert.ok(error.tried.some((line) => line.includes('随包') && line.includes(`缺 ${BUILDS.reactJsxRuntime}`)),
      `缺 jsx-runtime 时 tried 要指名（实际：${error.tried.join('；')}）`);
    return true;
  });
});

test('导出的产物清单：四个 vendor 构建 + React 许可，upstream 与随包一致', async (t) => {
  const root = tempDir(t, 'studymate-react-export-');
  const workspace = path.join(root, '学习资料');
  fs.mkdirSync(workspace, { recursive: true });
  writeExportWorkspace(workspace);
  const react = resolveReact(emptyEnv(t));

  const plan = planExport({ workspace, react });
  const byModule = new Map(plan.manifest.third_party.map((entry) => [entry.module, entry]));
  assert.equal(byModule.get('react').upstream, `lib/export/react-dist/${BUILDS.react}`);
  assert.equal(byModule.get('react-dom/client').upstream, `lib/export/react-dist/${BUILDS.reactDom}`);
  assert.equal(byModule.get('scheduler').upstream, `lib/export/react-dist/${BUILDS.scheduler}`);
  assert.equal(byModule.get('react').version, REACT_VERSION);

  const license = plan.products.find((product) => product.path === 'vendor/LICENSE.react');
  assert.ok(license, '产物里要有 vendor/LICENSE.react');
  assert.equal(license.role, 'asset');
  assert.equal(fs.readFileSync(license.from, 'utf8'), fs.readFileSync(path.join(REACT_DIST_DIR, 'LICENSE'), 'utf8'));

  // 整份清单里不许出现机器路径（临时工作区与随包目录都不行）。
  const manifest = JSON.stringify(plan.manifest);
  assert.ok(!manifest.includes(workspace), '清单里不许有工作区路径');
  assert.ok(!manifest.includes(REACT_DIST_DIR), '清单里不许有随包目录的机器路径');

  const outcome = await runExport({ workspace, react });
  assert.ok(outcome.files.includes('vendor/LICENSE.react'));
  assert.equal(outcome.react.source, '随包');
});
