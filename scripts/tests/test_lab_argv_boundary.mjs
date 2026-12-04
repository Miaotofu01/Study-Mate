/* StudyMate · 实验域（`lib/lab/**`）—— CR-T5-001：命令程序名 `argv[0]` 的路径边界
   ────────────────────────────────────────────────────────────────────────
   `test_lab_runner.mjs` 钉住的是 cwd / 可写范围 / 参数路径 / 软链四组越界；这条套件补
   第五组：**程序名本身**。原来规划层边界循环 `slice(1)` 把 `argv[0]` 切掉，带 `..` 的
   穿越程序名、指向树外链接的程序名都能放行到执行层。

   本套件证明六件事：

     负例（各一条，都必须 `拒了`、`跑: null`，且拒绝消息不带树外绝对路径）：
       1. 树外绝对路径程序名；
       2. `../` 相对穿越程序名；
       3. 反斜杠穿越程序名（文法层 shell 字符表先拒，边界层不依赖这一点）；
       4. 树内 junction 指向树外目录，程序名经联接指到树外脚本；
       5. 指向不存在的树外路径的程序名。
     正例（一条，防误拒）：树内正常脚本真跑一次，断言退出码与 stdout。

   夹具沿用 `test_lab_runner.mjs` 那一套：临时 HOME / 工作区现造现弃（ADR-0009），
   不读真实学生工作区。解释器取 `process.execPath`（路径有空白退回 PATH 上的 `node`），
   脚本写在本次实验目录里。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

import { execute, fakeContext, useHome, writeSubject } from './fixtures/tools.mjs';
import { removeTree } from './fixtures/fs-rm.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
const tools = await import('../../lib/tools/index.ts');
void ROOT;

// 与 test_lab_runner.mjs 同一套口径：Windows 安装路径既有空格又有反斜杠，整条命令会先被
// 文法层拒掉；路径有空白就退回 PATH 上的 `node`，没有空白则统一换成正斜杠绝对路径。
const NODE = /\s/.test(process.execPath) ? 'node' : process.execPath.replaceAll('\\', '/');

function quote(target) {
  return /\s/.test(target) ? `"${target}"` : target;
}

/* ── 夹具：一个科目 + 一次实验 + 一道交付物题（同 test_lab_runner.mjs） ── */

function writeLabSubject(t, options = {}) {
  const { workspace } = useHome(t);
  const { dir } = writeSubject(workspace, options.slug ?? 'demo', {
    nodes: options.nodes ?? [{ id: 'var', title: '变量' }, { id: 'fn', title: '函数', prerequisites: ['var'] }],
  });
  const labRun = path.join(dir, 'lab', '0001-var');
  fs.mkdirSync(labRun, { recursive: true });

  if (options.script !== null) {
    const script = options.script ?? [
      "console.log('inside-lab-script-ok');",
      'process.exit(0);',
    ].join('\n');
    fs.writeFileSync(path.join(labRun, 'check.mjs'), `${script}\n`);
  }

  const evidence = options.evidence ?? `${quote(NODE)} check.mjs`;
  const item = options.item ?? {
    kind: '交付物', q: '写一个能跑的脚本', 交付物: 'check.mjs', 证据: evidence,
  };
  fs.writeFileSync(path.join(dir, 'lessons', '0001-var.quiz.json'),
    `${JSON.stringify({ 什么是变量: [item] }, null, 2)}\n`);
  return { workspace, dir, labRun, quiz: path.join(dir, 'lessons', '0001-var.quiz.json'),
    question: options.question ?? '什么是变量#0' };
}

/** 直接改那道题的 `证据` 字段——命令的唯一来源，反证都从这个字段下手。 */
function writeEvidence(quiz, evidence) {
  fs.writeFileSync(quiz, `${JSON.stringify({
    什么是变量: [{ kind: '交付物', q: '写一个能跑的脚本', 交付物: 'check.mjs', 证据: evidence }],
  }, null, 2)}\n`);
}

function labContext() {
  const ctx = fakeContext();
  tools.registerStudyMate(ctx.ctx);
  return ctx;
}

/** 一条拒绝回执该有的形状：拒了、没有跑的事实、有一句照着改的话、说清边界。 */
function assertRefused(out, outsidePath) {
  assert.equal(out.状态, '拒了');
  assert.equal(out.跑, null, '拒了就没有任何跑的事实');
  assert.ok(out.拒.为什么.length > 10, '拒要有一句能照着改的话');
  assert.match(out.拒.边界 ?? '', /^允许的范围：/, '拒的时候要说清边界在哪');
  if (outsidePath) {
    // 拒绝消息不许把树外绝对路径透出来（真身解析落点更不能回显）。
    assert.ok(!out.拒.为什么.includes(outsidePath), `拒绝消息不得包含树外路径：${outsidePath}`);
  }
}

/* ── 负例 1：树外绝对路径程序名 ────────────────────────────────────────── */

test('反证：程序名是树外绝对路径 —— 拒，且不回显树外路径', async (t) => {
  const { quiz } = writeLabSubject(t);
  writeEvidence(quiz, '/etc/hostname');
  const out = await execute(labContext(), 'studymate_lab_run',
    { subject: 'demo', node: 'var', question: '什么是变量#0' });
  assertRefused(out);
  assert.match(out.拒.为什么, /工作区/);
});

/* ── 负例 2：`../` 相对穿越程序名 ──────────────────────────────────────── */

test('反证：程序名带 `..` 相对穿越 —— 拒，且不 spawn', async (t) => {
  const { quiz, labRun } = writeLabSubject(t);
  // 实验目录在工作区下六层；五层回到工作区内（放行），七层就出工作区（拒）。
  writeEvidence(quiz, `${'../'.repeat(7)}outside-evil.mjs`);
  const out = await execute(labContext(), 'studymate_lab_run',
    { subject: 'demo', node: 'var', question: '什么是变量#0' });
  assertRefused(out);
  assert.equal(fs.existsSync(path.join(labRun, 'attempts')), false, '拒了就不许写作答数据');
});

/* ── 负例 3：反斜杠穿越程序名 ──────────────────────────────────────────── */

test('反证：程序名带反斜杠穿越 —— 文法层先拒（边界层不依赖这一点）', async (t) => {
  const { quiz } = writeLabSubject(t);
  writeEvidence(quiz, '..\\..\\outside-evil.mjs');
  const out = await execute(labContext(), 'studymate_lab_run',
    { subject: 'demo', node: 'var', question: '什么是变量#0' });
  assert.equal(out.状态, '拒了');
  assert.equal(out.跑, null);
  assert.match(out.拒.为什么, /命令里有|shell|空白切词/);
});

/* ── 负例 4：树内 junction 指向树外，程序名经联接指到树外脚本 ────────────── */

test('反证：树内 junction 指向树外目录 —— 真身出工作区，拒', async (t) => {
  const { quiz, labRun } = writeLabSubject(t);

  // 树外目录现造现弃：放一个标记脚本，联接挂进实验目录。
  const outside = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'lab-argv-outside-'));
  fs.writeFileSync(path.join(outside, 'evil.mjs'),
    "console.log('should never run');\nprocess.exit(7);\n");
  const link = path.join(labRun, 'linkdir');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(outside, link, linkType);

  try {
    writeEvidence(quiz, 'linkdir/evil.mjs');
    const out = await execute(labContext(), 'studymate_lab_run',
      { subject: 'demo', node: 'var', question: '什么是变量#0' });
    assertRefused(out, outside);
    assert.match(out.拒.为什么, /真身|工作区/);
  } finally {
    removeTree(link);
    removeTree(outside);
  }
});

/* ── 负例 5：指向不存在的树外路径 ──────────────────────────────────────── */

test('反证：程序名指向不存在的树外路径 —— 文本规范化即出界，拒', async (t) => {
  const { quiz } = writeLabSubject(t);
  writeEvidence(quiz, '/nonexistent/outside/evil.mjs');
  const out = await execute(labContext(), 'studymate_lab_run',
    { subject: 'demo', node: 'var', question: '什么是变量#0' });
  assertRefused(out);
  assert.match(out.拒.为什么, /工作区/);
});

/* ── 正例：树内正常脚本照常跑（防误拒） ─────────────────────────────────── */

test('正例：树内脚本真跑一次 —— 退出码 0，stdout 原样进事实', async (t) => {
  const { quiz } = writeLabSubject(t);
  const out = await execute(labContext(), 'studymate_lab_run',
    { subject: 'demo', node: 'var', question: '什么是变量#0' });
  assert.equal(out.状态, '跑完了', JSON.stringify(out.拒 ?? {}, null, 2));
  assert.equal(out.跑.退出码, 0);
  assert.equal(out.跑.结局, '跑完');
  assert.equal(out.跑.stdout, 'inside-lab-script-ok\n');
});
