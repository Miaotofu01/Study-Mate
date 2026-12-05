/* 题型推断收敛到 core 一份判据（CR-T4-003）· **阅读端这一半**
   ────────────────────────────────────────────────────────────────────────
   `lib/client.js` 的 `questionKind` 与 `lib/core/rules.ts` 的 `inferQuestionKind`
   是同一份判据的两份实现：阅读端零构建，不能 import core 那份，所以这里用**表驱动**
   把同一批输入分别喂给两端，断言结果完全一致（含 `null`）——一边改了另一边没跟上就红。
   专属字段表本身也对账：阅读端那份字面量必须等于 core 的 `QUESTION_KIND_SHAPES` 去掉
   共享字段（`SHARED_QUESTION_FIELDS`）算出来的那份。

   显式写了 `kind` 的那条路不在这张表里：那是客户端自己的「显式优先」，core 的推断
   只管「没写 kind 时按字段推」，表里的输入一律不带 `kind`。

   另钉 `SubjectiveBody` 在 kind 为 null 时的呈现：不崩、不乱归类——没有参考内容块可给
   就不展开参考答案那一块（判分要点是共享字段，有就照常给；「展开」按钮只在有东西可展开
   时出现）。 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  inferQuestionKind,
  QUESTION_KINDS,
  QUESTION_KIND_SHAPES,
  SHARED_QUESTION_FIELDS,
} from '../../lib/core/rules.ts';
import { clientInternals, findByProp, viewText } from './fixtures/client_harness.mjs';

const {
  SubjectiveBody,
  questionKind: clientKind,
  QUESTION_KIND_EXCLUSIVE_FIELDS,
} = clientInternals();

/** 展开态的主观题正文（`open` 是父组件给的 prop，这里直接置 true）。 */
function body(item, kind, open = true) {
  return SubjectiveBody({
    item, kind, open, setOpen: () => {}, self: null, onSelf: () => {}, lab: null,
  });
}

/** 元素树里的「参考内容」块（每块一个标题 + 一段正文）。 */
const refs = (node) => findByProp(node, 'className', 'smb-ref');
const refTitles = (node) => refs(node).map((ref) => viewText(ref));

// kind-less 输入 → 期望的推断结果。覆盖四种题型、共享字段、冲突与推不出来。
const CASES = [
  // 客观题
  [{ opts: ['a', 'b'], ans: 0, why: 'w' }, '客观题'],
  [{ ans: 0 }, '客观题'],
  [{ ans: '0' }, '客观题'], // 只看字段在不在，不看值的类型
  [{ opts: '不是数组' }, '客观题'], // 同上：形状不看
  [{ why: 'w' }, '客观题'], // 哪个专属字段都行，不必齐全
  // 开放题
  [{ answer: 'a', criteria: 'c' }, '开放题'],
  [{ answer: 'a' }, '开放题'],
  // 预测验证（CR-T4-003 的主案：预测 + 共享 criteria 不再误判成开放题）
  [{ 预测: 'p', 比对: 'b' }, '预测验证'],
  [{ 预测: 'p', criteria: 'c' }, '预测验证'],
  [{ 比对: 'b' }, '预测验证'],
  // 交付物
  [{ 交付物: 'd', 证据: 'e' }, '交付物'],
  [{ 交付物: 'd' }, '交付物'],
  [{ 证据: 'e' }, '交付物'],
  // 推不出来 / 冲突：都返回 null，不猜
  [{ q: '只有题面' }, null],
  [{}, null],
  [{ criteria: 'c' }, null], // criteria 是共享字段，单独出现不认作任何题型
  [{ q: 'q', criteria: 'c' }, null],
  [{ opts: ['a'], answer: 'a' }, null],
  [{ opts: ['a'], 预测: 'p' }, null],
  [{ answer: 'a', 交付物: 'd' }, null],
  [{ opts: ['a'], ans: 0, 预测: 'p', 比对: 'b', answer: 'a' }, null],
];

test('CR-T4-003：同一张表喂两端，推断结果完全一致（含 null）', () => {
  for (const [item, expected] of CASES) {
    const core = inferQuestionKind(item);
    const client = clientKind(item);
    assert.equal(core, expected, `core 对 ${JSON.stringify(item)} 应推断 ${expected}，实际 ${core}`);
    assert.equal(client, expected, `client 对 ${JSON.stringify(item)} 应推断 ${expected}，实际 ${client}`);
    assert.equal(client, core, `两端对 ${JSON.stringify(item)} 不一致：core=${core}，client=${client}`);
  }
});

test('CR-T4-003：阅读端的专属字段表与 core 算出来的那份逐字一致', () => {
  const expected = {};
  for (const kind of QUESTION_KINDS) {
    expected[kind] = QUESTION_KIND_SHAPES[kind].required.filter((field) => !SHARED_QUESTION_FIELDS.includes(field));
  }
  assert.deepEqual(QUESTION_KIND_EXCLUSIVE_FIELDS, expected);
});

test('CR-T4-003：显式 kind 照旧优先（客户端自己的那条路）', () => {
  assert.equal(clientKind({ kind: '预测验证', q: 'q', opts: ['a'], answer: 'a' }), '预测验证');
  assert.equal(clientKind({ kind: '客观题', q: 'q' }), '客观题');
  // 不在词表里的 kind 不算显式，退回字段推断
  assert.equal(clientKind({ kind: '选择题', q: 'q', answer: 'a' }), '开放题');
});

test('CR-T4-003：kind 为 null 时不给参考内容块，也不崩', () => {
  const node = body({ q: '一道没写 kind、也推不出来的题。' }, null);
  assert.equal(refs(node).length, 0, '未知题型没有参考内容块可给');
  assert.doesNotMatch(viewText(node), /参考答案/, '不该冒出一块参考答案');
  const textarea = findByProp(node, 'data-proto', 'subjective-answer')[0];
  assert.equal(textarea.props.placeholder, '先自己写一遍。', '没东西可展开时不提示「再展开」');
});

test('CR-T4-003：kind 为 null 但有 criteria 时，判分要点照常给', () => {
  const node = body({ q: 'q', criteria: '说清因果。' }, null);
  const titles = refTitles(node);
  assert.equal(titles.length, 1, `只有判分要点那一块：${titles.join('｜')}`);
  assert.ok(titles[0].startsWith('判分要点'), `第一块是判分要点：${titles[0]}`);
  assert.match(titles.join('｜'), /说清因果。/, '判分要点的正文要原样在');
});

test('CR-T4-003：kind 为 null 时「展开」按钮只在有东西可展开时出现', () => {
  // 没参考内容可展开：连按钮都不出（没东西可展开）
  const closed = body({ q: 'q' }, null, false);
  assert.equal(findByProp(closed, 'className', 'smb-btn').length, 0, '没东西可展开时不出「展开」按钮');
  assert.match(viewText(closed), /题型未识别/, '提示要说清题型未识别');
  // 有判分要点可展开：按钮在
  const withCriteria = body({ q: 'q', criteria: 'c' }, null, false);
  const buttons = findByProp(withCriteria, 'className', 'smb-btn');
  assert.equal(buttons.length, 1, '有判分要点可展开时按钮在');
  assert.match(viewText(buttons[0]), /展开参考内容/, '按钮文案照旧');
});
