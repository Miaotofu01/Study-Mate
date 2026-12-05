/* 阅读端题型推断与 core 旧题库口径对账（CR-T4-003 / #362）
   ────────────────────────────────────────────────────────────────────────
   复裁结论：原报告「criteria 排在预测/交付物之前导致顺序漂移」不成立——
   `docs/规范/课件内容格式.md:331-334` 与 `lib/core/rules.ts:309-328` 写明：旧题库省 kind
   时只按 `opts`/`ans` ↔ 客观题、`answer`/`criteria` ↔ 开放题 两种旧字段推断；
   `预测验证` / `交付物` 必须显式写 `kind`，不参与 kind-less 推断。

   这套套件把两端**真调**起来逐条对账：
     · 客户端：`lib/client.js` 工厂闭包里的 `questionKind`（经 internals 钩子取出）；
     · core：`lib/core/rules.ts` 的 `inferQuestionKind`（无 kind 推断）与
       `questionKindProblem`（显式 kind 检查）。
   无 kind 的 case 断言两端结果逐字一致（含 `null`）；显式 kind 的 case 分别断言直通与未知词表。

   另有一条呈现侧断言：kind 为 `null`、item 缺 `answer`/`criteria` 时，`SubjectiveBody`
   不抛、不渲染「参考答案」块、不出展开按钮。
*/
import test from 'node:test';
import assert from 'node:assert/strict';

import { clientInternals, findByProp, viewText } from './fixtures/client_harness.mjs';
import { inferQuestionKind, questionKindProblem } from '../../lib/core/rules.ts';

const client = clientInternals();
const { questionKind, SubjectiveBody } = client;

/* ── 一、无 kind 推断：client 镜像与 core inferQuestionKind 逐条一致 ── */

const inferenceCases = [
  { name: "ans 是字符串 '0'：字段存在即客观题（不看值类型）", item: { ans: '0' }, want: '客观题' },
  { name: 'opts 不是数组：字段存在即客观题', item: { opts: 'x' }, want: '客观题' },
  { name: '客观 + 开放两组字段同现：形状冲突，null 不猜', item: { opts: ['a'], answer: 'a' }, want: null },
  { name: 'opts 与 criteria 同现：形状冲突，null 不猜', item: { opts: ['a'], criteria: 'c' }, want: null },
  { name: '只有预测字段：不参与 kind-less 推断，null', item: { 预测: 'p' }, want: null },
  { name: '预测 + criteria：criteria 是开放题信号 → 开放题', item: { 预测: 'p', criteria: 'c' }, want: '开放题' },
  { name: '只有 criteria：开放题', item: { criteria: 'c' }, want: '开放题' },
  { name: '空壳：推不出来，null', item: {}, want: null },
];

for (const one of inferenceCases) {
  test(`推断对账：${one.name}`, () => {
    const fromClient = questionKind(one.item);
    const fromCore = inferQuestionKind(one.item);
    assert.equal(fromClient, one.want, `客户端结果应为 ${String(one.want)}`);
    assert.equal(fromCore, one.want, `core 结果应为 ${String(one.want)}`);
    assert.equal(fromClient, fromCore, 'client 镜像与 core 推断不一致');
  });
}

/* ── 二、显式 kind：词表内直通；词表外两端都不认 ── */

test('显式 kind 在词表内直通：{kind:预测验证,预测:p} → 预测验证', () => {
  const item = { kind: '预测验证', q: '对照题面', 预测: 'p' };
  assert.equal(questionKind(item), '预测验证');
  // core 上游检查：合法显式 kind 不报 unknown-kind（题面这条共同前提另行管，不在本套件范围）
  assert.notEqual(questionKindProblem(item).code, 'unknown-kind');
});

test('显式 kind 不在词表：client 不认（null），core 报 unknown-kind', () => {
  const item = { kind: '选择题' };
  assert.equal(questionKind(item), null);
  const problem = questionKindProblem(item);
  assert.equal(problem.code, 'unknown-kind');
});

/* ── 三、呈现侧：未知题型安全降级 ── */

function renderSubjective(item, kind, open = false) {
  return SubjectiveBody({
    item, kind, open, setOpen: () => {}, self: null, onSelf: () => {}, lab: null,
  });
}

test('未知题型（kind=null、缺 answer/criteria）：不抛、无参考答案块、无展开按钮', () => {
  let node;
  assert.doesNotThrow(() => { node = renderSubjective({}, null); }, '未知题型渲染不该抛');
  // 参考块：一个 smb-ref 都不该有
  assert.equal(findByProp(node, 'className', 'smb-ref').length, 0, '未知题型不该出参考内容块');
  // 展开按钮文案以「展开」开头；答疑入口未传，自评按钮文案是三档自评，不会混进来
  const buttons = findByProp(node, 'className', 'smb-btn');
  const reveal = buttons.filter((b) => viewText(b).startsWith('展开'));
  assert.equal(reveal.length, 0, '没有可展开字段时不该出展开按钮');
  assert.doesNotMatch(viewText(node), /参考答案/, '未知题型文案里不该谎称有参考答案');
});

test('未知题型带 criteria：只出判分要点一块，不猜参考答案', () => {
  const node = renderSubjective({ criteria: '说清因果。' }, null, true);
  const refs = findByProp(node, 'className', 'smb-ref');
  assert.equal(refs.length, 1, '只有 criteria 一块');
  assert.match(viewText(refs[0]), /判分要点/);
  assert.doesNotMatch(viewText(node), /参考答案/);
});
