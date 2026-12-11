/* #350 · 阅读端「题已答完」chip 与课件头提示条
   ────────────────────────────────────────────────────────────────────────────────
   这一份只钉**接线与文案**，不重算完成度（算术在 `lib/core/coverage.ts`，由
   `test_core_coverage.mjs` 逐条钉）：

     1. `node.attempts.coverage.complete` 时顶栏多一个「题已答完」chip，title 里带
        「作答 n/n · 答对 r」与「每个锚点都答对过」/「还有锚点没答对过」；
     2. 只有**还没开始**的节点才在课件头挂提示条：题答完只是证据，进度要学生跟总控说；
        提示条不出现「已学完」这种置位词；
     3. 旧 payload（没有 `coverage`）退回原来的数法：顶栏仍显示「作答 n/total」，
        不冒出 chip、也不冒提示条——升级 Host 之前界面不能空着，也不能假装完成。

   加载方式与其他客户端套件同一套：client.js 没有 export，走
   `fixtures/client_harness.mjs` 的内部件钩子拿 `LessonPage`。 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { clientInternals, resetHookState, setHookState, viewText } from './fixtures/client_harness.mjs';

const { LessonPage } = clientInternals();

/* ── 夹具：一课两题、一个 resolved 锚点 ────────────────────────────────── */

const ANCHOR = '精确命中';

function makeNode(over = {}) {
  return {
    id: 'n1', number: '1', title: '第一课', kind: '概念', tier: '未开始', raw_status: '未开始',
    objective: '说清变量是什么',
    anchors: [{ text: ANCHOR, level: 2, line: 3, resolution: 'resolved', keys: [ANCHOR], candidates: [] }],
    pool: { [ANCHOR]: [{ q: '一' }, { q: '二' }] },
    lesson: 'demo/1-第一课.md',
    lesson_md: '# 第一课\n\n正文。\n',
    attempts: {
      present: true,
      version: 'v1',
      questions: {},
      drafts: {},
      coverage: {
        total: 2, answered: 2, right: 2, complete: true, every_anchor_right: true,
        anchors: [{ key: ANCHOR, total: 2, answered: 2, right: 2 }],
      },
    },
    ...over,
  };
}

const subject = {
  slug: 'demo', name: '演示科目', nodes: [], stats: {}, glossary: [], reference: [],
  records: [], misconceptions: [], status: '进行中',
};

/** `LessonPage` 的 useState 按调用次序取值；这一串与 `test_client_learning_notes.mjs` 同一套。 */
const STATE = [true, true, 'right', '笔记', null, null, null, null, new Set(), false, 0,
  { rects: [], markers: [] }, 1400, 0, { left: 0, right: 0 }];

function render(node, attempts = new Map()) {
  resetHookState();
  setHookState(STATE);
  try {
    return LessonPage({
    subject, node, lesson: { meta: {}, blocks: [], sections: [] },
    attempts, record: () => {}, labRuns: new Map(), onLabRun: () => {},
    onLesson: () => {}, onQuote: () => {}, quote: null, onQuoteClear: () => {},
    widths: { left: 264, right: 372 }, onResizePane: () => {}, hostKit: {},
      onSubject: () => {},
    });
  } finally {
    resetHookState();
  }
}

/** 找 className 里含某个类名的节点（桩把 class 放在 props.className）。 */
function findClass(node, name, found = []) {
  if (node === null || node === undefined || typeof node !== 'object') return found;
  if (Array.isArray(node)) {
    for (const item of node) findClass(item, name, found);
    return found;
  }
  const cls = node.props && node.props.className;
  if (typeof cls === 'string' && cls.split(/\s+/).includes(name)) found.push(node);
  if ('children' in node) findClass(node.children, name, found);
  if (node.props && node.props.children !== undefined) findClass(node.props.children, name, found);
  return found;
}

/* ── 1. 答完题：chip 在，提示条在 ─────────────────────────────────────── */

test('题全答完：顶栏多「题已答完」chip，title 说明答对几道、锚点是否都答对过', () => {
  const view = render(makeNode());
  const text = viewText(view);

  assert.match(text, /作答 2\/2/, '顶栏的作答读数改由 coverage 给');
  assert.match(text, /题已答完/);
  const chips = findClass(view, 'smb-chip--done');
  assert.equal(chips.length, 1, '只该有一个「题已答完」chip');
  assert.equal(chips[0].props.title, '作答 2/2 · 答对 2 · 每个锚点都答对过');
});

test('还没开始的节点：课件头挂提示条，让学生去跟总控说，而不是自己置「已学完」', () => {
  const text = viewText(render(makeNode()));

  assert.match(text, /这一课的题都答完了/);
  assert.match(text, /每个锚点都答对过一次了/);
  assert.match(text, /跟它说一声「这一课学完了」/);
  assert.match(text, /置为「学习中」/);
  // 提示条是「去报告」，不是置位命令：不能出现「已学完」这种把状态写死的话
  const notes = findClass(render(makeNode()), 'smb-note--info');
  assert.equal(notes.length, 1, '只该有一条提示条');
  assert.ok(!viewText(notes[0]).includes('已学完'), '提示条不该出现「已学完」');
});

test('还没每个锚点都答对：提示条照挂，但把「还有锚点没答对过」说清楚', () => {
  const node = makeNode({
    attempts: {
      present: true, version: 'v1', questions: {}, drafts: {},
      coverage: {
        total: 2, answered: 2, right: 1, complete: true, every_anchor_right: false,
        anchors: [{ key: ANCHOR, total: 2, answered: 2, right: 1 }],
      },
    },
  });
  const view = render(node);
  const text = viewText(view);

  assert.match(text, /还有锚点没答对过/);
  assert.match(findClass(view, 'smb-chip--done')[0].props.title, /答对 1 · 还有锚点没答对过/);
});

/* ── 2. 已经开始了：不再推销那句话 ───────────────────────────────────── */

test('学习中/已学完的节点：chip 照样显示，提示条不再出现', () => {
  for (const tier of ['学习中', '已学完']) {
    const text = viewText(render(makeNode({ tier, raw_status: tier })));
    assert.match(text, /题已答完/, `${tier} 仍要能看到题答完了`);
    assert.ok(!text.includes('这一课的题都答完了'), `${tier} 不该再挂「去跟总控说」的提示条`);
  }
});

/* ── 3. 旧 Host：退回旧数法，不假装完成 ───────────────────────────────── */

test('没有 coverage 字段：仍按旧的「节点前缀数键」显示作答读数，不冒 chip 与提示条', () => {
  const node = makeNode({ attempts: { present: true, version: 'v1', questions: {}, drafts: {} } });
  const attempts = new Map([['n1|' + ANCHOR + '|0', { at: '', chosen: 0, correct: true, seq: 0, pending: 0 }]]);
  const view = render(node, attempts);
  const text = viewText(view);

  assert.match(text, /作答 1\/2/);
  assert.ok(!text.includes('题已答完'));
  assert.ok(!text.includes('这一课的题都答完了'));
});
