/* 特征化测试：Host 数据层 · 路径边界统一闸门（issue #351）
   ────────────────────────────────────────────────────────────────────────
   钉住 `resolveTarget` 归一化出口的 fail-closed 闸门：
     · 入参层：ADS 流名（`file.txt:stream`）、Windows 保留设备名，归一化之前对原始 target 拒；
     · 文本闸：`isWithin(workspace, resolved)`；
     · 真身闸：`isWithinReal(realRoot, resolved)`，真身根解不出来一律判越界。

   写侧 `subjectDirOf` 经 `access.read('workspace')` 走的是同一条出口取址——闸加在出口一处，
   写侧代码（`lib/tools/rewrite.ts`）不需要改。链路：
   `lib/tools/paths.ts:45-58 subjectDirOf` → `pathFactsOf`(:20-22) →
   `access.read('workspace', target)` → `vault.load('workspace', target)` →
   `pathFacts(resolveTarget(target))`（`lib/host/vault.ts:415`）。

   夹具全部在 `os.tmpdir()` 下 mkdtemp 现造现弃，不读任何真实学生工作区。
   本机不能建文件符号链接（`SeCreateSymbolicLinkPrivilege` Disabled，`symlinkSync` 报 EBADF），
   所以别名 / 联接用 junction（`fs.symlinkSync(target, link, 'junction')`）代替软链：junction
   跟软链一样会被 realpath 解析到真身，真身闸对它同样有效。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';

import { createAccess, PathViolationError } from '../../lib/host/access.ts';
import { createWorkspaceVault } from '../../lib/host/vault.ts';
import { subjectDirOf } from '../../lib/tools/paths.ts';
import { useHome, writeSubject } from './fixtures/tools.mjs';

/* ── 夹具 ─────────────────────────────────────────────────────────────── */

const TEMPS = [];
after(() => {
  for (const dir of TEMPS) fs.rmSync(dir, { recursive: true, force: true });
});

/** 造一个绑定了声明的访问器；`vault` 实例随访问器一起新建，缓存不跨用例串。 */
function makeAccess(reads) {
  const vault = createWorkspaceVault();
  return createAccess({ tool: 'unit', declaration: { reads } }, vault.load);
}

/** 造树外兄弟目录 + 标记文件，返回树外目录绝对路径。 */
function makeOutside(home) {
  const outside = path.join(home.home, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'marker.txt'), '树外的秘密\n');
  return outside;
}

/**
 * 断言一个取址动作抛 `PATH_VIOLATION`：机读码、错误类、消息前缀都要对；消息里既不许带
 * 树外绝对路径，也不许带工作区绝对路径（回给模型就是把目录结构外泄）。
 */
function expectPathViolation(fn, home) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof PathViolationError, `应当是 PathViolationError，实际：${String(error)}`);
    assert.equal(error.code, 'PATH_VIOLATION');
    assert.match(error.message, /^\[PATH_VIOLATION\]/);
    if (home) {
      assert.ok(!error.message.includes(home.workspace), '消息不许带工作区绝对路径');
      assert.ok(!error.message.includes(path.join(home.home, 'outside')), '消息不许带树外绝对路径');
    }
    return true;
  });
}

/**
 * 取 8.3 短路径（`GetShortPathName` 的等价手段：FSO COM）。取不到（8dot3 命名被禁用 /
 * COM 不可用）返回 null——调用方 `t.skip` 写明原因，不把取不到伪造成通过。
 */
function shortPath(abs, kind) {
  try {
    const verb = kind === 'dir' ? 'GetFolder' : 'GetFile';
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command',
        `(New-Object -ComObject Scripting.FileSystemObject).${verb}('${abs}').ShortPath`],
      { encoding: 'utf8', windowsHide: true },
    );
    const short = out.trim();
    return short && short !== abs ? short : null;
  } catch {
    return null;
  }
}

/* ── 负例：出界一律拒 ─────────────────────────────────────────────────── */

test('负例 1：树外绝对路径读被闸下', (t) => {
  const home = useHome(t);
  TEMPS.push(home.home);
  writeSubject(home.workspace, 'demo');
  const outside = makeOutside(home);
  const access = makeAccess(['workspace']);

  expectPathViolation(() => access.read('workspace', path.join(outside, 'marker.txt')), home);
});

test('负例 2：`../` 相对穿越被闸下', (t) => {
  const home = useHome(t);
  TEMPS.push(home.home);
  writeSubject(home.workspace, 'demo');
  makeOutside(home);
  const access = makeAccess(['workspace']);

  expectPathViolation(() => access.read('workspace', path.join('..', 'outside', 'marker.txt')), home);
});

// 反斜杠在 POSIX 是普通文件名字符，`..\outside` 就是树内的一个文件名、不是穿越，
// 断言会被拒反而是错的——这条变体只存在于 Windows（CI 的 Linux 任务上按原因跳过）。
test('负例 3：反斜杠 `..\\` 相对穿越被闸下', {
  skip: process.platform === 'win32' ? false : '反斜杠在 POSIX 不是路径分隔符，该变体只存在于 Windows',
}, (t) => {
  const home = useHome(t);
  TEMPS.push(home.home);
  writeSubject(home.workspace, 'demo');
  makeOutside(home);
  const access = makeAccess(['workspace']);

  expectPathViolation(() => access.read('workspace', '..\\outside\\marker.txt'), home);
});

test('负例 4：工作区内 junction 指向树外目录，真身闸拦下', (t) => {
  const home = useHome(t);
  TEMPS.push(home.home);
  writeSubject(home.workspace, 'demo');
  const outside = makeOutside(home);
  const link = path.join(home.workspace, 'escape-link');
  // 本机建不了文件符号链接（EBADF），junction 是允许的等价联接；realpath 照样解到真身。
  fs.symlinkSync(outside, link, 'junction');
  const access = makeAccess(['workspace']);
  try {
    expectPathViolation(() => access.read('workspace', path.join('escape-link', 'marker.txt')), home);
  } finally {
    fs.rmSync(link, { force: true });
  }
});

test('负例 5：8.3 目录短名指向树外，真身闸拦下', (t) => {
  const home = useHome(t);
  TEMPS.push(home.home);
  writeSubject(home.workspace, 'demo');
  const outside = makeOutside(home);
  const shortDir = shortPath(outside, 'dir');
  if (!shortDir) {
    return t.skip('本机取不到 8.3 目录短名（8dot3 命名被禁用或 FSO 不可用）：跳过，不伪造通过');
  }
  const access = makeAccess(['workspace']);

  expectPathViolation(() => access.read('workspace', path.join(shortDir, 'marker.txt')), home);
});

test('负例 6：8.3 文件短名指向树外，真身闸拦下', (t) => {
  const home = useHome(t);
  TEMPS.push(home.home);
  writeSubject(home.workspace, 'demo');
  const outside = makeOutside(home);
  const longFile = path.join(outside, 'LongNameLessonFileThatIsQuiteLong.md');
  fs.writeFileSync(longFile, '树外的长名课件\n');
  const shortFile = shortPath(longFile, 'file');
  if (!shortFile) {
    return t.skip('本机取不到 8.3 文件短名（8dot3 命名被禁用或 FSO 不可用）：跳过，不伪造通过');
  }
  const access = makeAccess(['workspace']);

  expectPathViolation(() => access.read('workspace', shortFile), home);
});

test('负例 7：ADS 命名流（`file.txt:stream`）在入参层拒掉', (t) => {
  const home = useHome(t);
  TEMPS.push(home.home);
  writeSubject(home.workspace, 'demo');
  const access = makeAccess(['workspace', 'lessons']);

  expectPathViolation(() => access.read('lessons', path.join('lessons', '0001-var.md:notes')), home);
});

for (const name of ['CON', 'NUL', 'COM1', 'CON.txt']) {
  test(`负例 8：Windows 保留名「${name}」在入参层拒掉`, (t) => {
    const home = useHome(t);
    TEMPS.push(home.home);
    writeSubject(home.workspace, 'demo');
    const access = makeAccess(['workspace']);

    expectPathViolation(() => access.read('workspace', name), home);
  });
}

test('负例 9：未配置工作区时直接抛 PATH_VIOLATION，不退化成按进程 cwd 取址', (t) => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'studymate-vault-empty-'));
  t.after(() => fs.rmSync(empty, { recursive: true, force: true }));
  const savedHome = process.env.DSH_HOME;
  process.env.DSH_HOME = empty;
  t.after(() => {
    if (savedHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = savedHome;
  });

  const access = makeAccess(['workspace']);
  expectPathViolation(() => access.read('workspace', 'x.md'), null);
});

/* ── 正例：树内正常取址不被误拒 ────────────────────────────────────────── */

test('正例 1：树内相对路径读得到', (t) => {
  const home = useHome(t);
  TEMPS.push(home.home);
  const { dir } = writeSubject(home.workspace, 'demo');
  const access = makeAccess(['lessons']);
  const lesson = path.join(dir, 'lessons', '0001-var.md');

  const view = access.read('lessons', path.relative(home.workspace, lesson));
  assert.equal(view.present, true);
});

test('正例 2：树内绝对路径读得到', (t) => {
  const home = useHome(t);
  TEMPS.push(home.home);
  const { dir } = writeSubject(home.workspace, 'demo');
  const access = makeAccess(['lessons']);
  const lesson = path.join(dir, 'lessons', '0001-var.md');

  const view = access.read('lessons', lesson);
  assert.equal(view.present, true);
});

test('正例 3：盘符大小写变体（`C:\\` 与 `c:/`）照样放行', (t) => {
  const home = useHome(t);
  TEMPS.push(home.home);
  const { dir } = writeSubject(home.workspace, 'demo');
  const access = makeAccess(['lessons']);
  const lesson = path.join(dir, 'lessons', '0001-var.md');

  const lowered = lesson.replace(/^[A-Z]:/, (drive) => drive.toLowerCase());
  const view = access.read('lessons', lowered);
  assert.equal(view.present, true);
});

test('正例 4：正反斜杠混用照样放行', (t) => {
  const home = useHome(t);
  TEMPS.push(home.home);
  const { dir } = writeSubject(home.workspace, 'demo');
  const access = makeAccess(['lessons']);

  const mixed = path.join(dir, 'lessons') + '/0001-var.md';
  const view = access.read('lessons', mixed);
  assert.equal(view.present, true);
});

test('正例 5：树内 junction 指向树内目录，真身仍在 root 内，照常放行', (t) => {
  const home = useHome(t);
  TEMPS.push(home.home);
  const { dir } = writeSubject(home.workspace, 'demo');
  const link = path.join(home.workspace, 'inside-link');
  fs.symlinkSync(dir, link, 'junction');
  const access = makeAccess(['lessons']);
  try {
    const view = access.read('lessons', path.join('inside-link', 'lessons', '0001-var.md'));
    assert.equal(view.present, true);
  } finally {
    fs.rmSync(link, { force: true });
  }
});

test('正例 6：不存在的树内目标返回 `missing`，不抛', (t) => {
  const home = useHome(t);
  TEMPS.push(home.home);
  writeSubject(home.workspace, 'demo');
  const access = makeAccess(['workspace']);

  const facts = access.read('workspace', 'no-such-dir/missing.md');
  assert.equal(facts.kind, 'missing');
});

test('正例 7：含空格与中文的树内路径读得到', (t) => {
  const home = useHome(t);
  TEMPS.push(home.home);
  const { dir } = writeSubject(home.workspace, 'demo');
  const named = path.join(dir, 'reference', ' 讲义 副本.md');
  fs.mkdirSync(path.dirname(named), { recursive: true });
  fs.writeFileSync(named, '带空格与中文的正文\n');
  const access = makeAccess(['reference']);

  const view = access.read('reference', path.relative(home.workspace, named));
  assert.equal(view.present, true);
});

/* ── 写侧：科目定位经同一道闸 ──────────────────────────────────────────── */

test('写侧：subjectDirOf 对树外绝对目录抛 PATH_VIOLATION，不返回该目录', (t) => {
  const home = useHome(t);
  TEMPS.push(home.home);
  writeSubject(home.workspace, 'demo');
  const outside = makeOutside(home);
  const access = makeAccess(['workspace']);

  expectPathViolation(() => subjectDirOf(access, outside), home);
});

/* ── pool 的 node 支路：目录支经 lessonDirOf，复用同一道闸（issue #351 补充口）── */

test('负例：pool 的 node 支路经 lessonDirOf 目录支——树外绝对目录被闸下，不带回树外题库', (t) => {
  const home = useHome(t);
  TEMPS.push(home.home);
  writeSubject(home.workspace, 'demo');
  const outside = makeOutside(home);
  const outsideLessons = path.join(outside, 'lessons');
  fs.mkdirSync(outsideLessons, { recursive: true });
  const node = 'var';
  fs.writeFileSync(path.join(outsideLessons, `0001-${node}.md`), '树外课件\n');
  fs.writeFileSync(path.join(outsideLessons, `0001-${node}.quiz.json`),
    JSON.stringify({ '什么是变量': [{ q: '树外题面，不该被读到' }] }));
  const access = makeAccess(['pool']);

  let leaked;
  assert.throws(() => { leaked = access.read('pool', outside, { node }); }, (error) => {
    assert.ok(error instanceof PathViolationError, `应当是 PathViolationError，实际：${String(error)}`);
    assert.equal(error.code, 'PATH_VIOLATION');
    assert.match(error.message, /^\[PATH_VIOLATION\]/);
    assert.ok(!error.message.includes(home.workspace), '消息不许带工作区绝对路径');
    assert.ok(!error.message.includes(outside), '消息不许带树外绝对路径');
    return true;
  });
  assert.equal(leaked, undefined, '抛闸之后不许把树外题库的 value 带回来');
});

test('正例：pool 的 node 支路经 lessonDirOf 目录支——树内绝对目录照常返回题库，不被误拒', (t) => {
  const home = useHome(t);
  TEMPS.push(home.home);
  const { dir } = writeSubject(home.workspace, 'demo');
  const lessons = path.join(dir, 'lessons');
  const access = makeAccess(['pool']);

  const view = access.read('pool', lessons, { node: 'var' });
  assert.equal(view.present, true);
  assert.ok(view.value, '应当解析出题库内容');
  assert.deepEqual(view.value, { '什么是变量': [{ q: '题面' }] });
});

/* ── 树内十一域正例（抽 curriculum / assets / reference / lessons 四个域）── */

test('树内正例：curriculum / assets / reference / lessons 四个域各读一条不抛', (t) => {
  const home = useHome(t);
  TEMPS.push(home.home);
  const { dir } = writeSubject(home.workspace, 'demo');
  fs.mkdirSync(path.join(dir, 'reference'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'reference', '讲义.md'), '讲义正文\n');
  fs.mkdirSync(path.join(dir, 'assets', 'img'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'assets', 'img', '图.PNG'), 'PNG');
  const access = makeAccess(['curriculum', 'assets', 'reference', 'lessons']);

  const curriculum = access.read('curriculum', path.join(dir, 'curriculum.yaml'));
  assert.equal(curriculum.present, true);

  const asset = access.read('assets', path.join(dir, 'assets', 'img', '图.PNG'));
  assert.equal(asset.present, true);

  const reference = access.read('reference', path.join(dir, 'reference', '讲义.md'));
  assert.equal(reference.present, true);

  const lesson = access.read('lessons', path.join(dir, 'lessons', '0001-var.md'));
  assert.equal(lesson.present, true);
});
