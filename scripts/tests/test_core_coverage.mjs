/* #350 · 作答完成度（`lib/core/coverage.ts`）
   ────────────────────────────────────────────────────────────────────────────────
   这一份只钉**算术与口径**，不碰界面（界面接线由 `test_client_coverage_chip.mjs` 钉）：

     · 题 id 必须是 `<题库键>#<0 起题号>`，与阅读端落盘的那一份逐字一致；
     · 「答过」看 attempts 里有没有 `上次结果`，「答对」只看最近一次的 `对 === true`；
     · 题库里已经没有的旧键不算；同一个题库键出现两次只按第一份数；
     · `complete` 是「题都答过」，`every_anchor_right` 是「每个锚点都答对过」——两件事；
     · 纯函数：不改入参、不读盘、不读钟，同样的输入永远同样的输出。 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { computeCoverage, questionId } from '../../lib/core/coverage.ts';

/* ── 小夹具 ───────────────────────────────────────────────────────────── */

/** 一道「答了」的题；`right` 决定最近一次答对没有。 */
function answered(right, at = '2026-06-01T10:00:00+08:00') {
  return { 上次结果: { 时: at, 选: 0, 对: right } };
}

function groupsOf(...pairs) {
  return pairs.map(([key, count]) => ({ key, questions: new Array(count).fill({ q: '?' }) }));
}

/* ── 1. 题 id 的唯一出处 ──────────────────────────────────────────────── */

test('题 id 是 `<题库键>#<0 起题号>`：与阅读端 attemptQuestionId 落盘的形状一字不差', () => {
  assert.equal(questionId('函数的调用', 0), '函数的调用#0');
  assert.equal(questionId('a|b', 3), 'a|b#3', '题库键里本来就可以有竖线');
});

/* ── 2. 没作答过 ─────────────────────────────────────────────────────── */

test('没作答过：五数全 0，complete / every_anchor_right 都是 false，明细照给', () => {
  for (const latest of [undefined, null, {}]) {
    const coverage = computeCoverage(groupsOf(['甲', 2], ['乙', 1]), latest);
    assert.deepEqual(coverage, {
      total: 3, answered: 0, right: 0, complete: false, every_anchor_right: false,
      anchors: [{ key: '甲', total: 2, answered: 0, right: 0 }, { key: '乙', total: 1, answered: 0, right: 0 }],
    });
  }
});

/* ── 3. 答了一部分 ───────────────────────────────────────────────────── */

test('答了一部分：只数有 `上次结果` 的题，complete 仍是 false', () => {
  const coverage = computeCoverage(groupsOf(['甲', 2], ['乙', 1]), {
    '甲#0': answered(true),
  });
  assert.equal(coverage.answered, 1);
  assert.equal(coverage.right, 1);
  assert.equal(coverage.complete, false);
  // 甲的 1/2 里有一道答对，乙没答——不是「每个锚点都答对过」
  assert.equal(coverage.every_anchor_right, false);
});

/* ── 4. 题答完 ≠ 每锚点答对 ──────────────────────────────────────────── */

test('题全答过但有一道错：complete 为 true，every_anchor_right 仍可为 true（错的那道之后答对过）', () => {
  const coverage = computeCoverage(groupsOf(['甲', 2]), {
    '甲#0': answered(false),   // 先错
    '甲#1': answered(true),
  });
  assert.equal(coverage.complete, true);
  assert.equal(coverage.right, 1);
  // 甲这个锚点至少答对过一次——「每锚点答对」看的是有没有答对过，不是全对
  assert.equal(coverage.every_anchor_right, true);
});

test('两个锚点：一个答对过、一个全错，complete 为 true 但 every_anchor_right 为 false', () => {
  const coverage = computeCoverage(groupsOf(['甲', 1], ['乙', 1]), {
    '甲#0': answered(true),
    '乙#0': answered(false),
  });
  assert.equal(coverage.complete, true);
  assert.deepEqual(coverage.anchors, [
    { key: '甲', total: 1, answered: 1, right: 1 },
    { key: '乙', total: 1, answered: 1, right: 0 },
  ]);
  assert.equal(coverage.every_anchor_right, false);
});

/* ── 5. 口径：最近一次、严格 true、旧键不算 ───────────────────────────── */

test('只认最近一次的 `对 === true`：`"true"`、`1`、缺字段都不算答对', () => {
  const coverage = computeCoverage(groupsOf(['甲', 4]), {
    '甲#0': { 上次结果: { 对: 'true' } },
    '甲#1': { 上次结果: { 对: 1 } },
    '甲#2': { 上次结果: {} },
    '甲#3': answered(true),
  });
  assert.equal(coverage.answered, 4, '有上次结果就算答过');
  assert.equal(coverage.right, 1, '只有严格 true 才算答对');
  assert.equal(coverage.complete, true);
});

test('题记录是 null / 上次结果缺：不算答过、更不算答对', () => {
  const coverage = computeCoverage(groupsOf(['甲', 2]), {
    '甲#0': null,
    '甲#1': { 上次结果: null },
  });
  assert.equal(coverage.answered, 1);
  assert.equal(coverage.right, 0);
});

test('题库里已经没有的旧键不算完成度：学生改过题库，旧作答不撑 complete', () => {
  const coverage = computeCoverage(groupsOf(['甲', 1]), {
    '甲#0': answered(true),
    '旧锚点#0': answered(true),
    '旧锚点#1': answered(true),
  });
  assert.equal(coverage.total, 1);
  assert.equal(coverage.answered, 1);
  assert.equal(coverage.right, 1);
  assert.deepEqual(coverage.anchors.map((one) => one.key), ['甲']);
});

test('同一个题库键在两个锚点里出现：只按第一份数，total 不虚高', () => {
  const coverage = computeCoverage(groupsOf(['甲', 2], ['甲', 5]), { '甲#0': answered(true) });
  assert.equal(coverage.total, 2);
  assert.equal(coverage.anchors.length, 1);
  assert.equal(coverage.answered, 1);
});

test('题号从 0 数：`甲#2` 不是两道题里的那两道，不撑 complete', () => {
  const coverage = computeCoverage(groupsOf(['甲', 2]), { '甲#2': answered(true) });
  assert.equal(coverage.answered, 0);
  assert.equal(coverage.complete, false);
});

/* ── 6. 空题库 ───────────────────────────────────────────────────────── */

test('没有题（没锚点 / 锚点没分到题）：total 为 0，两个结论都不成立', () => {
  for (const groups of [[], groupsOf(['甲', 0])]) {
    const coverage = computeCoverage(groups, { '甲#0': answered(true) });
    assert.equal(coverage.total, 0);
    assert.equal(coverage.answered, 0);
    assert.equal(coverage.complete, false);
    assert.equal(coverage.every_anchor_right, false);
  }
});

/* ── 7. 纯函数 ───────────────────────────────────────────────────────── */

test('不改入参：冻结的 groups 与 latest 传进去也不炸，结果可重复', () => {
  const groups = Object.freeze(groupsOf(['甲', 1]).map((one) => Object.freeze(one)));
  const latest = Object.freeze({ '甲#0': Object.freeze(answered(true)) });
  const first = computeCoverage(groups, latest);
  const second = computeCoverage(groups, latest);
  assert.deepEqual(first, second);
  assert.deepEqual(latest, { '甲#0': { 上次结果: { 时: '2026-06-01T10:00:00+08:00', 选: 0, 对: true } } });
});
