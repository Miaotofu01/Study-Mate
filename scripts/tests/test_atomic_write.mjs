/* 特征化测试：Host 半数据层 · 三处写盘的原子发布（CR-T1-001）
   ────────────────────────────────────────────────────────────────────────
   钉住 attempts / annotations / reference 三条写盘路径都走「同目录临时文件 → fsync →
   rename 覆盖」的原子发布：
     1. 中断模拟：rename 之前注入失败，目标文件仍是旧内容，目录里不留临时文件；
     2. 版本冲突：过期 expectedVersion 照旧被 409 拒绝，原文件字节不变（沿用既有栅栏语义）；
     3. 正常路径：写入成功、落盘内容与版本号正确、临时文件不残留；
     4. 不可见性：临时文件（点开头、.tmp 收尾）存在期间，目录枚举读法不把它当业务文件。

   故障注入只在本测试进程内临时替换 `fs.renameSync`，跑完在 finally 里还原；夹具全部在
   `os.tmpdir()` 下 `mkdtemp` 现造现弃，不读真实学生工作区。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';

import { attemptsVersion, readAttempts, writeAttempts } from '../../lib/attempts.ts';
import { annotationsVersion, readAnnotations, writeAnnotations } from '../../lib/annotations.ts';
import { listReference, referenceVersion, writeReference } from '../../lib/reference.ts';
import { readLibrary } from '../../lib/library.ts';

/* ── 临时科目：跑完即弃 ───────────────────────────────────────────────── */

const TEMPS = [];
after(() => {
  for (const dir of TEMPS) fs.rmSync(dir, { recursive: true, force: true });
});

const SUBJECT = 'demo';
const NODE = 'net.layers';

/** 一份最小科目：一个节点、一份带锚点的课件与题库，attempts / annotations / reference 三个目录同放。 */
function makeSubject() {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'studymate-atomic-'));
  TEMPS.push(root);
  const workspace = path.join(root, 'ws');
  const subjectDir = path.join(workspace, '.learning', 'subjects', SUBJECT);
  fs.mkdirSync(path.join(subjectDir, 'lessons'), { recursive: true });
  fs.writeFileSync(path.join(subjectDir, 'subject.yaml'), 'slug: demo\nname: 原子写\n');
  fs.writeFileSync(path.join(subjectDir, 'curriculum.yaml'), 'nodes:\n  - id: net.layers\n    title: 分层\n');
  fs.writeFileSync(path.join(subjectDir, 'progress.yaml'), 'updated_at: "2026-09-24"\nnodes: {}\nproject:\n  current: ""\n');
  fs.writeFileSync(path.join(subjectDir, 'lessons', '0001-net.layers.md'),
    '# 分层\n\n::: quiz 理解 锚点：每层各管一段\n:::\n');
  fs.writeFileSync(path.join(subjectDir, 'lessons', '0001-net.layers.quiz.json'), JSON.stringify({
    '每层各管一段': [
      { q: '哪一层解析域名？', opts: ['应用层', '传输层', '网络层', '链路层'], ans: 0, why: 'DNS 在应用层。' },
    ],
  }, null, 2) + '\n');
  return {
    root,
    workspace,
    subjectDir,
    attemptsDir: path.join(subjectDir, 'attempts'),
    annotationsDir: path.join(subjectDir, 'annotations'),
    referenceDir: path.join(subjectDir, 'reference'),
  };
}

/** 唯一的 operationId：模块级台账只在内存里，测试之间不能撞 id。 */
let seq = 0;
function op(name) {
  seq += 1;
  return `${name}-${process.pid}-${seq}`;
}

/** 目录里所有像临时件的名字（点开头、.tmp 收尾）；目录不存在时返回空。 */
function leftovers(dir) {
  try {
    return fs.readdirSync(dir).filter((name) => name.startsWith('.') && name.endsWith('.tmp'));
  } catch {
    return [];
  }
}

/** 一条最普通的标注：第 3 行的块里 [2, 6) 这一段。 */
function annotation(overrides = {}) {
  return {
    id: 'a-1',
    note: '这里要回看',
    ranges: [{ line: 3, kind: 'para', hash: 'h-1', start: 2, end: 6 }],
    created: '2026-11-10T09:00:00.000Z',
    modified: '2026-11-10T09:00:00.000Z',
    ...overrides,
  };
}

/** 把 fs.renameSync 替换成抛错的桩；返回还原函数。 */
function stubRenameFailure() {
  const original = fs.renameSync;
  fs.renameSync = () => {
    throw Object.assign(new Error('注入的 rename 故障'), { code: 'EIO' });
  };
  return () => { fs.renameSync = original; };
}

/* ── attempts：正常路径 / 冲突 / 中断 ──────────────────────────────────── */

test('attempts 正常路径：落盘内容与版本号正确，临时件不残留', () => {
  const { workspace, attemptsDir } = makeSubject();
  const baseline = attemptsVersion({ workspace, subject: SUBJECT, node: NODE });

  const wrote = writeAttempts({
    workspace, subject: SUBJECT, node: NODE,
    questions: { '每层各管一段#0': { 选: 0, 对: true } },
    expectedVersion: baseline, operationId: op('attempts-first'),
    now: '2026-09-24T13:05:00.000Z',
  });
  assert.equal(wrote.ok, true, JSON.stringify(wrote));
  assert.match(wrote.version, /^[0-9a-f]{16}$/);
  assert.notEqual(wrote.version, baseline);

  const read = readAttempts({ workspace, subject: SUBJECT, node: NODE });
  assert.equal(read.version, wrote.version);
  assert.deepEqual(read.data, wrote.attempts);
  assert.deepEqual(leftovers(attemptsDir), [], '成功路径不许留临时文件');
});

test('attempts 版本冲突：过期 expectedVersion 被拒，原文件字节不变', () => {
  const { workspace, attemptsDir } = makeSubject();
  const baseline = attemptsVersion({ workspace, subject: SUBJECT, node: NODE });
  const first = writeAttempts({
    workspace, subject: SUBJECT, node: NODE,
    questions: { '每层各管一段#0': { 选: 0, 对: true } },
    expectedVersion: baseline, operationId: op('attempts-conflict-first'),
    now: '2026-09-24T13:05:00.000Z',
  });
  assert.equal(first.ok, true, JSON.stringify(first));
  const file = readAttempts({ workspace, subject: SUBJECT, node: NODE }).file;
  const before = fs.readFileSync(file);

  const stale = writeAttempts({
    workspace, subject: SUBJECT, node: NODE,
    questions: { '每层各管一段#0': { 选: 1, 对: false } },
    expectedVersion: baseline, operationId: op('attempts-conflict-stale'),
    now: '2026-09-24T13:06:00.000Z',
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.status, 409);
  assert.equal(stale.error.code, 'version-conflict');
  assert.deepEqual(fs.readFileSync(file), before, '冲突拒绝时原文件一字不变');
  assert.deepEqual(leftovers(attemptsDir), []);
});

test('attempts 中断模拟：rename 前注入失败，旧文件保留、无临时残留', () => {
  const { workspace, attemptsDir } = makeSubject();
  const baseline = attemptsVersion({ workspace, subject: SUBJECT, node: NODE });
  const first = writeAttempts({
    workspace, subject: SUBJECT, node: NODE,
    questions: { '每层各管一段#0': { 选: 0, 对: true } },
    expectedVersion: baseline, operationId: op('attempts-fault-first'),
    now: '2026-09-24T13:05:00.000Z',
  });
  assert.equal(first.ok, true, JSON.stringify(first));
  const file = readAttempts({ workspace, subject: SUBJECT, node: NODE }).file;
  const before = fs.readFileSync(file);

  const restore = stubRenameFailure();
  try {
    const failed = writeAttempts({
      workspace, subject: SUBJECT, node: NODE,
      questions: { '每层各管一段#0': { 选: 1, 对: false } },
      expectedVersion: first.version, operationId: op('attempts-fault-stub'),
      now: '2026-09-24T13:06:00.000Z',
    });
    assert.equal(failed.ok, false, 'rename 失败必须冒错误，不能静默成功');
    assert.equal(failed.error.code, 'write-failed');
  } finally {
    restore();
  }
  assert.deepEqual(fs.readFileSync(file), before, '失败后旧文件必须原样保留');
  assert.deepEqual(leftovers(attemptsDir), [], '失败路径必须清掉临时文件');

  // 故障恢复后应能再写。
  const recovered = writeAttempts({
    workspace, subject: SUBJECT, node: NODE,
    questions: { '每层各管一段#0': { 选: 1, 对: false } },
    expectedVersion: first.version, operationId: op('attempts-fault-recover'),
    now: '2026-09-24T13:07:00.000Z',
  });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
});

/* ── annotations：正常路径 / 冲突 / 中断 ────────────────────────────────── */

test('annotations 正常路径：落盘内容与版本号正确，临时件不残留', () => {
  const { workspace, annotationsDir } = makeSubject();
  const baseline = annotationsVersion({ workspace, subject: SUBJECT, node: NODE });

  const wrote = writeAnnotations({
    workspace, subject: SUBJECT, node: NODE,
    annotations: [annotation()],
    expectedVersion: baseline, operationId: op('annotations-first'),
    now: '2026-09-24T13:05:00.000Z',
  });
  assert.equal(wrote.ok, true, JSON.stringify(wrote));
  assert.match(wrote.version, /^[0-9a-f]{16}$/);
  assert.notEqual(wrote.version, baseline);

  const read = readAnnotations({ workspace, subject: SUBJECT, node: NODE });
  assert.equal(read.version, wrote.version);
  assert.deepEqual(read.data, wrote.annotations);
  assert.deepEqual(leftovers(annotationsDir), [], '成功路径不许留临时文件');
});

test('annotations 版本冲突：过期 expectedVersion 被拒，原文件字节不变', () => {
  const { workspace, annotationsDir } = makeSubject();
  const baseline = annotationsVersion({ workspace, subject: SUBJECT, node: NODE });
  const first = writeAnnotations({
    workspace, subject: SUBJECT, node: NODE,
    annotations: [annotation({ note: '第一次' })],
    expectedVersion: baseline, operationId: op('annotations-conflict-first'),
    now: '2026-09-24T13:05:00.000Z',
  });
  assert.equal(first.ok, true, JSON.stringify(first));
  const file = readAnnotations({ workspace, subject: SUBJECT, node: NODE }).file;
  const before = fs.readFileSync(file);

  const stale = writeAnnotations({
    workspace, subject: SUBJECT, node: NODE,
    annotations: [annotation({ note: '被挡的第二次' })],
    expectedVersion: baseline, operationId: op('annotations-conflict-stale'),
    now: '2026-09-24T13:06:00.000Z',
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.status, 409);
  assert.equal(stale.error.code, 'version-conflict');
  assert.deepEqual(fs.readFileSync(file), before, '冲突拒绝时原文件一字不变');
  assert.deepEqual(leftovers(annotationsDir), []);
});

test('annotations 中断模拟：rename 前注入失败，旧文件保留、无临时残留', () => {
  const { workspace, annotationsDir } = makeSubject();
  const baseline = annotationsVersion({ workspace, subject: SUBJECT, node: NODE });
  const first = writeAnnotations({
    workspace, subject: SUBJECT, node: NODE,
    annotations: [annotation({ note: '第一次' })],
    expectedVersion: baseline, operationId: op('annotations-fault-first'),
    now: '2026-09-24T13:05:00.000Z',
  });
  assert.equal(first.ok, true, JSON.stringify(first));
  const file = readAnnotations({ workspace, subject: SUBJECT, node: NODE }).file;
  const before = fs.readFileSync(file);

  const restore = stubRenameFailure();
  try {
    const failed = writeAnnotations({
      workspace, subject: SUBJECT, node: NODE,
      annotations: [annotation({ note: '写一半被打断' })],
      expectedVersion: first.version, operationId: op('annotations-fault-stub'),
      now: '2026-09-24T13:06:00.000Z',
    });
    assert.equal(failed.ok, false, 'rename 失败必须冒错误，不能静默成功');
    assert.equal(failed.error.code, 'write-failed');
  } finally {
    restore();
  }
  assert.deepEqual(fs.readFileSync(file), before, '失败后旧文件必须原样保留');
  assert.deepEqual(leftovers(annotationsDir), [], '失败路径必须清掉临时文件');

  const recovered = writeAnnotations({
    workspace, subject: SUBJECT, node: NODE,
    annotations: [annotation({ note: '恢复后再写' })],
    expectedVersion: first.version, operationId: op('annotations-fault-recover'),
    now: '2026-09-24T13:07:00.000Z',
  });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
});

/* ── reference：正常路径 / 冲突 / 中断 ─────────────────────────────────── */

test('reference 正常路径：落盘内容与版本号正确，临时件不残留', () => {
  const { workspace, referenceDir } = makeSubject();
  const baseline = referenceVersion({ workspace, subject: SUBJECT });

  const wrote = writeReference({
    workspace, subject: SUBJECT, title: '我的讲义', markdown: '正文第一行\n',
    expectedVersion: baseline, operationId: op('reference-first'), now: 0,
  });
  assert.equal(wrote.ok, true, JSON.stringify(wrote));
  assert.match(wrote.version, /^[0-9a-f]{16}$/);
  assert.notEqual(wrote.version, baseline);
  assert.deepEqual(leftovers(referenceDir), [], '成功路径不许留临时文件');

  const listed = listReference({ subjectDir: path.join(workspace, '.learning', 'subjects', SUBJECT) });
  assert.equal(listed.entries.length, 1);
  assert.equal(listed.entries[0].path, wrote.entry.path);
});

test('reference 版本冲突：过期 expectedVersion 被拒，原文件字节不变', () => {
  const { workspace, referenceDir } = makeSubject();
  const baseline = referenceVersion({ workspace, subject: SUBJECT });
  const first = writeReference({
    workspace, subject: SUBJECT, title: '讲义甲', markdown: '甲正文\n',
    expectedVersion: baseline, operationId: op('reference-conflict-first'), now: 0,
  });
  assert.equal(first.ok, true, JSON.stringify(first));
  const file = path.join(referenceDir, first.entry.path);
  const before = fs.readFileSync(file);

  const stale = writeReference({
    workspace, subject: SUBJECT, title: '讲义乙', markdown: '被挡的正文\n',
    expectedVersion: baseline, operationId: op('reference-conflict-stale'), now: 0,
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.status, 409);
  assert.equal(stale.error.code, 'version-conflict');
  assert.deepEqual(fs.readFileSync(file), before, '冲突拒绝时原文件一字不变');
  assert.deepEqual(leftovers(referenceDir), []);
});

test('reference 中断模拟：rename 前注入失败，旧文件保留、无临时残留', () => {
  const { workspace, referenceDir } = makeSubject();
  const baseline = referenceVersion({ workspace, subject: SUBJECT });
  const first = writeReference({
    workspace, subject: SUBJECT, title: '讲义甲', markdown: '甲正文\n',
    expectedVersion: baseline, operationId: op('reference-fault-first'), now: 0,
  });
  assert.equal(first.ok, true, JSON.stringify(first));
  const file = path.join(referenceDir, first.entry.path);
  const before = fs.readFileSync(file);

  const restore = stubRenameFailure();
  try {
    const failed = writeReference({
      workspace, subject: SUBJECT, title: '讲义乙', markdown: '写一半被打断\n',
      expectedVersion: first.version, operationId: op('reference-fault-stub'), now: 0,
    });
    assert.equal(failed.ok, false, 'rename 失败必须冒错误，不能静默成功');
    assert.equal(failed.error.code, 'write-failed');
  } finally {
    restore();
  }
  assert.deepEqual(fs.readFileSync(file), before, '失败后旧文件必须原样保留');
  assert.deepEqual(leftovers(referenceDir), [], '失败路径必须清掉临时文件');

  const recovered = writeReference({
    workspace, subject: SUBJECT, title: '讲义乙', markdown: '恢复后正文\n',
    expectedVersion: first.version, operationId: op('reference-fault-recover'), now: 0,
  });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
});

/* ── 不可见性：临时件不进目录枚举 ──────────────────────────────────────── */

test('不可见性：点开头的 .tmp 临时件不被 reference 清单枚举成业务文件', () => {
  const { workspace, referenceDir } = makeSubject();
  writeReference({
    workspace, subject: SUBJECT, title: '讲义', markdown: '正文\n',
    expectedVersion: referenceVersion({ workspace, subject: SUBJECT }),
    operationId: op('invisible-real'), now: 0,
  });
  // 仿原子发布期间落盘的临时件：点开头、.tmp 收尾、带 pid 与随机段。
  fs.writeFileSync(path.join(referenceDir, '.讲义.md.12345.ab12cd34ef567890.tmp'), '半截临时内容');

  const listed = listReference({ subjectDir: path.join(workspace, '.learning', 'subjects', SUBJECT) });
  assert.equal(listed.entries.length, 1, '临时件不该进 reference 清单');
  assert.equal(listed.entries[0].path, '讲义.md');

  const library = readLibrary({ workspace });
  const subject = library.subjects.find((item) => item.slug === SUBJECT);
  assert.equal(subject.reference.length, 1, 'payload 里同样不出现临时件');
  assert.equal(subject.reference[0].path, '讲义.md');
});

test('不可见性：attempts 目录里的 .tmp 临时件不影响作答读取', () => {
  const { workspace, attemptsDir } = makeSubject();
  const wrote = writeAttempts({
    workspace, subject: SUBJECT, node: NODE,
    questions: { '每层各管一段#0': { 选: 0, 对: true } },
    expectedVersion: attemptsVersion({ workspace, subject: SUBJECT, node: NODE }),
    operationId: op('invisible-attempts'),
    now: '2026-09-24T13:05:00.000Z',
  });
  assert.equal(wrote.ok, true, JSON.stringify(wrote));
  fs.writeFileSync(path.join(attemptsDir, '.0001-net.layers.json.12345.ab12cd34ef567890.tmp'), '{"半截":');

  const read = readAttempts({ workspace, subject: SUBJECT, node: NODE });
  assert.deepEqual(read.data, wrote.attempts, '真实作答记录仍按固定文件名读出');
  assert.equal(leftovers(attemptsDir).length, 1, '夹具预埋的临时件还在目录里（仅用于验证读法不捡它）');
});
