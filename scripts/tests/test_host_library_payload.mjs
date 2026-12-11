/* 特征化测试：Host 半数据层 · lib/library.ts 读一份工作区得到什么 payload
   ────────────────────────────────────────────────────────────────────────
   测试对象是**行为**（输入 → 输出/抛错），不是实现：断言只碰 readLibrary() 的返回值，
   不碰文件扩展名、私有函数名或模块内部结构。后续把 .mjs 改写成 TypeScript 源时，
   这个套件应当原样通过。
   数据在 fs.mkdtemp 造的临时目录里现造现弃，仓库里不存样例数据。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';

import { readLibrary, buildLibrary } from '../../lib/library.ts';
import { removeFile } from './fixtures/fs-rm.mjs';

/* ── 临时工作区：跑完即弃 ─────────────────────────────────────────────── */

const TEMPS = [];
after(() => {
  for (const dir of TEMPS) fs.rmSync(dir, { recursive: true, force: true });
});

function tmpRoot() {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'studymate-host-library-'));
  TEMPS.push(dir);
  return dir;
}

/** tree 的键是相对路径；值是字符串就原样写，否则当 JSON 写。 */
function writeTree(base, tree) {
  for (const [rel, content] of Object.entries(tree)) {
    const file = path.join(base, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`);
  }
}

/** 把一份「科目目录内的相对路径 → 内容」铺到 .learning/subjects/<dirName>/ 下。 */
function subjectTree(dirName, files) {
  const out = {};
  for (const [rel, content] of Object.entries(files)) out[`.learning/subjects/${dirName}/${rel}`] = content;
  return out;
}

/** 一份能读成 payload 的最小科目：两个节点、一份带锚点的课件与题库。 */
function minimalSubject() {
  return {
    'subject.yaml': [
      'slug: demo',
      'name: 演示科目',
      'goal: 把最小科目读成一份 payload',
      'status: 学习中',
      'created_at: "2026-01-02T03:04:05+08:00"',
      '',
    ].join('\n'),
    'curriculum.yaml': [
      'nodes:',
      '  - id: 变量',
      '    title: 变量',
      '    kind: 概念',
      '    objective: 说清变量是什么',
      '    concepts: [绑定, 作用域]',
      '    pitfalls: [把赋值当成相等]',
      '    realworld: 记账时给每一笔起名字',
      '    practice: 给三个量起名',
      '    resources: [《入门》第 1 章]',
      '    status: 未开始',
      '  - id: 函数',
      '    title: 函数',
      '    kind: 概念',
      '    prerequisites: [变量]',
      'edges:',
      '  - from: 变量',
      '    to: 函数',
      '    reason: 先有绑定再谈调用',
      '',
    ].join('\n'),
    'progress.yaml': [
      'updated_at: "2026-05-06T07:08:09+08:00"',
      'project:',
      '  current: 演示项目',
      'misconceptions:',
      '  - 把赋值当成相等',
      'nodes:',
      '  变量:',
      '    status: 学习中',
      '    notes: 记住了绑定',
      '',
    ].join('\n'),
    'MISSION.md': ['# 演示使命', '', '## Why', '', '因为要演示。', '', '## 成功标准', '', '- 读出 payload', ''].join('\n'),
    'GLOSSARY.md': ['## 基础', '', '**绑定**: 名字指向值', '_Avoid_: 赋值', ''].join('\n'),
    'RESOURCES.md': '# 资源\n\n- 《入门》\n',
    'misconceptions.yaml': '[]\n',
    'learning-records/2026-05-06-第一次.md': ['# 第一次', '', '- 日期：2026-05-06', '', '读了变量。', ''].join('\n'),
    'lessons/1-变量.md': ['# 变量', '', '::: quiz 理解 锚点：精确命中', ':::', ''].join('\n'),
    'lessons/1-变量.quiz.json': { 精确命中: [{ q: '变量是什么', answer: '名字指向值', criteria: '说对即可' }] },
    'lessons/2-函数.md': '# 函数\n',
  };
}

/** 一份像样的共享记忆（#190）：画像三节里有内容的那一节 + 一条 `积累`。
    `fish 脾气` 在画像节里一次都不出现——否定断言不会因为共用词而假阳性。 */
const MEMORY_YAML = [
  '我是谁:',
  '  现有技能: [终端]',
  '',
  '教学偏好:',
  '  有效的讲法: []',
  '',
  '积累:',
  '  fish 脾气: 这台机器上 fish 不吃双横线。',
  '',
].join('\n');

/** `memory_md` 的期望值**手写**：画像三节里**有内容**的那一节，原样（投影只有这一节）。 */
const MEMORY_PROJECTION = ['我是谁:', '  现有技能: [终端]'].join('\n');

/** 旧格式（2.0.x 前）的共享记忆：`##` 分节 + bullet。2.0.4 审计后读侧补了兜底——
    新文件缺席、只有它时按旧格式读，载荷里的投影与读新格式同一份（见 `lib/memory-file.ts`）。 */
const LEGACY_MEMORY_MD = [
  '## 我是谁',
  '- 现有技能：终端',
  '',
  '## 积累',
  '- fish 脾气：这台机器上 fish 不吃双横线。',
  '',
].join('\n');

/** 旧格式读出来的投影：转换保留「键 + 一句话」，形状与新格式的投影一致。 */
const LEGACY_MEMORY_PROJECTION = ['我是谁:', '  现有技能: 终端'].join('\n');

/** #191 科目记忆：只对这门课成立的做法与事实（科目目录下那份 `MEMORY.yaml`）。用词在共享
    记忆里一次都不出现——否定断言不会因为共用词而假阳性。 */
const SUBJECT_MEMORY_YAML = [
  '# 科目记忆 —— 只对这门课成立的做法与事实。',
  '#',
  '积累:',
  '  演示环境: 这门课的 lab 要在 /tmp/lab-probe 下跑。',
  '',
].join('\n');

function makeWorkspace(tree = {}, { memory = MEMORY_YAML } = {}) {
  const root = tmpRoot();
  const workspace = path.join(root, 'ws');
  fs.mkdirSync(path.join(workspace, '.learning'), { recursive: true });
  if (memory !== null) writeTree(path.join(workspace, '.learning'), { 'MEMORY.yaml': memory });
  writeTree(workspace, tree);
  return { root, workspace };
}

function oneSubjectWorkspace() {
  return makeWorkspace(subjectTree('demo', minimalSubject()));
}

/* ── 顶层形状 ─────────────────────────────────────────────────────────── */

test('readLibrary 的顶层就那六个键，含义各自钉住', () => {
  const { workspace } = oneSubjectWorkspace();
  const payload = readLibrary({ workspace });

  assert.deepEqual(Object.keys(payload).sort(),
    ['generated_at', 'memory_md', 'subjects', 'today', 'unreadable', 'workspace']);
  // workspace 是解析后的绝对路径：调用方靠它知道自己在读哪个库
  assert.equal(payload.workspace, workspace);
  // generated_at 是 ISO 时间戳（只钉形状，不钉具体时刻）
  assert.match(payload.generated_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  // memory_md 是 .learning/MEMORY.yaml 里**画像三节**的投影（#190），没有就是空串：
  // 页面拿到的是学生画像，`积累`（角色攒下的干活笔记）一个字都不进展开的载荷
  assert.equal(payload.memory_md, MEMORY_PROJECTION);
  for (const fragment of ['积累', 'fish 脾气', '不吃双横线']) {
    assert.equal(payload.memory_md.includes(fragment), false,
      `载荷里出现了「${fragment}」：${payload.memory_md}`);
  }
  // today 取各科目 updated_at 的字典序最大者的前 10 位
  assert.equal(payload.today, '2026-05-06');
  assert.equal(payload.subjects.length, 1);
});

test('2.0.4 迁移期 载荷：只有旧名那份文件时按旧格式读，投影照旧、`积累` 照旧不进载荷', () => {
  const { workspace } = oneSubjectWorkspace();
  // 把新文件换回旧格式：模拟 2.0.x 用户升级前的盘面（审计里的真实形态）
  removeFile(path.join(workspace, '.learning', 'MEMORY.yaml'));
  fs.writeFileSync(path.join(workspace, '.learning', 'MEMORY.md'), LEGACY_MEMORY_MD);

  const payload = readLibrary({ workspace });

  assert.equal(payload.memory_md, LEGACY_MEMORY_PROJECTION, '旧格式的画像节要按同一份投影进载荷');
  for (const fragment of ['积累', 'fish 脾气', '不吃双横线']) {
    assert.equal(payload.memory_md.includes(fragment), false,
      `载荷里出现了「${fragment}」：${payload.memory_md}`);
  }
});

test('#191 载荷：科目记忆一个字都不进 payload（盘上那份带内容的科目记忆是活的）', () => {
  const tree = subjectTree('demo', { ...minimalSubject(), 'MEMORY.yaml': SUBJECT_MEMORY_YAML });
  const { workspace } = makeWorkspace(tree);
  // 正面：盘上真有一份**带内容**的科目记忆——不然这条否定断言只是「文件不存在」
  assert.match(fs.readFileSync(path.join(workspace, '.learning', 'subjects', 'demo', 'MEMORY.yaml'), 'utf8'),
    /lab-probe/, '夹具要真的把科目记忆写进科目目录');

  const payload = readLibrary({ workspace });

  // 载荷是给页面**展开**的：科目记忆既不在任何字段里，也不许从别的字段漏出来
  const dump = JSON.stringify(payload);
  for (const fragment of ['科目记忆', '演示环境', '/tmp/lab-probe']) {
    assert.equal(dump.includes(fragment), false, `载荷里出现了科目记忆的「${fragment}」：${dump}`);
  }
  assert.equal(payload.memory_md, MEMORY_PROJECTION, '共享记忆的画像三节照旧');
});

test('buildLibrary 与 readLibrary 是同一份实现，相对 workspace 按 root 解析', () => {
  const { root, workspace } = oneSubjectWorkspace();
  const relative = path.relative(root, workspace);
  assert.equal(buildLibrary({ workspace: relative, root }).workspace, workspace);
  // 两次调用的 generated_at 必然不同（毫秒级时间戳），其余部分逐字相同
  const { generated_at: first, ...fromBuild } = buildLibrary({ workspace: relative, root });
  const { generated_at: second, ...fromRead } = readLibrary({ workspace: relative, root });
  assert.match(first, /^\d{4}-\d{2}-\d{2}T/);
  assert.match(second, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(fromBuild, fromRead);
});

test('一个可用科目都没有时给空 payload（工作区在、课还没建），没有 workspace 才抛错', () => {
  const empty = makeWorkspace({});
  fs.mkdirSync(path.join(empty.workspace, '.learning', 'subjects'), { recursive: true });
  // 目录里躺着建课建到一半的科目目录（没有 curriculum.yaml）：那不算「读盘失败」，
  // 也不该变成页面上那张「读不到学习工作区」的错误卡——照实给空清单，页面自己说「还没有科目」（#90）
  fs.mkdirSync(path.join(empty.workspace, '.learning', 'subjects', '半成品'), { recursive: true });
  const blank = readLibrary({ workspace: empty.workspace });
  assert.deepEqual(blank.subjects, []);
  assert.equal(blank.workspace, empty.workspace);
  assert.equal(blank.today, '');
  assert.throws(() => readLibrary({}), /需要 workspace/);
  assert.throws(() => readLibrary({ workspace: path.join(empty.workspace, '不存在') }), /找不到学习工作区/);
});

/* ── 科目与节点形状 ───────────────────────────────────────────────────── */

test('科目与节点的键名是页面依赖的契约，逐个钉住', () => {
  const { workspace } = oneSubjectWorkspace();
  const [subject] = readLibrary({ workspace }).subjects;

  // 没有 `edges`：路线图不画连线了（#153），大纲里那份 edges 不再投影进载荷。
  assert.deepEqual(Object.keys(subject).sort(), [
    'continue_node', 'created_at', 'glossary', 'goal', 'levels',
    'misconception_issues', 'misconception_library', 'misconceptions', 'mission', 'name', 'nodes',
    'order', 'project', 'records', 'reference', 'reference_version', 'resources_md', 'slug',
    'stats', 'status', 'updated_at',
  ]);

  const [node] = subject.nodes;
  assert.deepEqual(Object.keys(node).sort(), [
    'anchors', 'annotations', 'attempts', 'concepts', 'id', 'kind', 'lab', 'lesson', 'lesson_md', 'level',
    'notes', 'number', 'objective', 'orphan_keys', 'orphans', 'pitfalls', 'pool', 'practice',
    'prerequisites', 'problem', 'question_kinds', 'raw_status', 'realworld', 'resources', 'tier',
    'title',
  ]);
});

test('课件正文整段内联进 payload，页面不必再回主机取第二次', () => {
  const { workspace } = oneSubjectWorkspace();
  const [subject] = readLibrary({ workspace }).subjects;
  const [变量, 函数] = subject.nodes;

  assert.equal(变量.lesson_md, '# 变量\n\n::: quiz 理解 锚点：精确命中\n:::\n');
  assert.equal(函数.lesson_md, '# 函数\n');
  // lesson 是 <slug>/<文件名>，正文里的相对图片靠它拼基准路径
  assert.equal(变量.lesson, 'demo/1-变量.md');
  assert.equal(变量.number, '1');
  // 题库整段内联，键就是锚点文本
  assert.deepEqual(Object.keys(变量.pool), ['精确命中']);
  // 找不到课件的节点给空值，不抛错
  assert.equal(函数.number, '2');
});

test('#350 作答完成度随 payload 给出（只数 resolved 锚点的题、忽略旧键），并且 progress.yaml 一个字不动', () => {
  const files = minimalSubject();
  // 节点 id 要能落进文件名（ASCII），attempts 的文件名与课件同名不同后缀，编号取四位
  files['curriculum.yaml'] = files['curriculum.yaml']
    .replace('id: 变量', 'id: vars')
    .replace('prerequisites: [变量]', 'prerequisites: [vars]');
  files['progress.yaml'] = files['progress.yaml'].replace('  变量:', '  vars:');
  files['lessons/0001-vars.md'] = files['lessons/1-变量.md'];
  files['lessons/0001-vars.quiz.json'] = { 精确命中: [{ q: '一', answer: '甲' }, { q: '二', answer: '乙' }] };
  delete files['lessons/1-变量.md'];
  delete files['lessons/1-变量.quiz.json'];
  const { workspace } = makeWorkspace(subjectTree('demo', files));

  const attempts = {
    节点: 'vars',
    课件: '0001-vars.md',
    最后写入: '2026-06-01T10:00:00+08:00',
    题: {
      '精确命中#0': { id: '精确命中#0', 作答历史: [], 上次结果: { 时: '2026-06-01T10:00:00+08:00', 选: 0, 对: true } },
      // 题库里已经没有的旧键：读得回来（界面要显示历史），但不撑完成度
      '旧锚点#0': { id: '旧锚点#0', 作答历史: [], 上次结果: { 时: '2026-06-01T09:00:00+08:00', 选: 1, 对: true } },
    },
  };
  const attemptsFile = path.join(workspace, '.learning', 'subjects', 'demo', 'attempts', '0001-vars.json');
  fs.mkdirSync(path.dirname(attemptsFile), { recursive: true });
  fs.writeFileSync(attemptsFile, `${JSON.stringify(attempts, null, 2)}\n`);
  const progressFile = path.join(workspace, '.learning', 'subjects', 'demo', 'progress.yaml');
  const before = fs.readFileSync(progressFile);

  const [subject] = readLibrary({ workspace }).subjects;
  const vars = subject.nodes.find((node) => node.id === 'vars');

  assert.deepEqual(vars.attempts.coverage, {
    total: 2,
    answered: 1,
    right: 1,
    complete: false,
    every_anchor_right: true,
    anchors: [{ key: '精确命中', total: 2, answered: 1, right: 1 }],
  });
  // 派生读数只进 payload：progress.yaml 的先状态与字节都不动（进度仍归总控写）
  assert.deepEqual(fs.readFileSync(progressFile), before);
});

test('#350 完成度是「当场读数」：答过的题全错时 complete 仍为 true、every_anchor_right 为 false', () => {
  const files = minimalSubject();
  files['curriculum.yaml'] = files['curriculum.yaml']
    .replace('id: 变量', 'id: vars')
    .replace('prerequisites: [变量]', 'prerequisites: [vars]');
  files['progress.yaml'] = files['progress.yaml'].replace('  变量:', '  vars:');
  files['lessons/0001-vars.md'] = files['lessons/1-变量.md'];
  files['lessons/0001-vars.quiz.json'] = { 精确命中: [{ q: '一', answer: '甲' }] };
  delete files['lessons/1-变量.md'];
  delete files['lessons/1-变量.quiz.json'];
  const { workspace } = makeWorkspace(subjectTree('demo', files));

  const attemptsFile = path.join(workspace, '.learning', 'subjects', 'demo', 'attempts', '0001-vars.json');
  fs.mkdirSync(path.dirname(attemptsFile), { recursive: true });
  fs.writeFileSync(attemptsFile, `${JSON.stringify({
    节点: 'vars', 课件: '0001-vars.md', 最后写入: '2026-06-01T10:00:00+08:00',
    题: { '精确命中#0': { id: '精确命中#0', 作答历史: [], 上次结果: { 时: '2026-06-01T10:00:00+08:00', 选: 1, 对: false } } },
  }, null, 2)}\n`);

  const vars = readLibrary({ workspace }).subjects[0].nodes.find((node) => node.id === 'vars');
  assert.equal(vars.attempts.coverage.complete, true, '题都答过了');
  assert.equal(vars.attempts.coverage.right, 0);
  assert.equal(vars.attempts.coverage.every_anchor_right, false, '没答对过就不算「每锚点答对」');
});

test('零节点的科目直接跳过：建课先建目录，不该出现在阅读端', () => {
  const tree = {
    ...subjectTree('demo', minimalSubject()),
    ...subjectTree('空壳', { 'subject.yaml': 'slug: 空壳\nname: 空壳\n' }),
  };
  const { workspace } = makeWorkspace(tree);
  const payload = readLibrary({ workspace });
  assert.deepEqual(payload.subjects.map((subject) => subject.slug), ['demo']);
  assert.deepEqual(payload.unreadable, []);
});

test('#222 一门科目读不了只坏那一门：其余照常，读不了的那门带原样错误（含文件:行:列）', () => {
  const tree = {
    ...subjectTree('demo', minimalSubject()),
    // 真机那份：缩进 7 个空格的裸 `&`，解析器按 YAML 语义拒（它是锚点）
    ...subjectTree('c-language', {
      'subject.yaml': 'slug: c-language\nname: C 语言\nstatus: 学习中\n',
      'curriculum.yaml': [
        'nodes:',
        '  - id: pointer',
        '    concepts:',
        '       &取地址、*引用、空指针、指针运算',
        '',
      ].join('\n'),
    }),
    // 形状不对也算「读不了」：一门坏不该把整份 payload 作废
    ...subjectTree('shape', {
      'subject.yaml': 'slug: shape\nname: 形状不对\n',
      'curriculum.yaml': 'nodes: {}\n',
    }),
  };
  const { workspace } = makeWorkspace(tree);
  // 默认仍是「坏数据当场抛错」（导出与原生工具要完整快照）：同一个工作区，不开开关就抛
  assert.throws(() => readLibrary({ workspace }), /不支持锚点/);
  // 阅读端开开关：以前这里也抛，整页只剩「读不到学习工作区」
  const payload = readLibrary({ workspace, isolateBrokenSubjects: true });

  assert.deepEqual(payload.subjects.map((subject) => subject.slug), ['demo'], '好的那门照常读出来');
  assert.deepEqual(payload.unreadable.map((item) => item.dir), ['c-language', 'shape'], '坏的那几门要点名');
  assert.match(payload.unreadable[0].error, /curriculum\.yaml:4:8: 不支持锚点 &/);
  assert.match(payload.unreadable[0].error, /&取地址/, '错误里要带那行原文，学生照着能去修');
  assert.match(payload.unreadable[1].error, /curriculum\.yaml 的 nodes 不是列表/);
});

test('科目档案类附件按各自口径解析', () => {
  const { workspace } = oneSubjectWorkspace();
  const [subject] = readLibrary({ workspace }).subjects;

  assert.deepEqual(subject.mission, {
    title: '演示使命',
    sections: { Why: ['因为要演示。'], 成功标准: ['读出 payload'] },
  });
  assert.deepEqual(subject.glossary,
    [{ title: '基础', terms: [{ term: '绑定', def: '名字指向值', avoid: '赋值' }] }]);
  assert.deepEqual(subject.records.map((record) => ({ file: record.file, title: record.title, date: record.date })),
    [{ file: '2026-05-06-第一次.md', title: '第一次', date: '2026-05-06' }]);
  assert.equal(subject.resources_md, '# 资源\n\n- 《入门》\n');
  // 误解记录**只有一个落点**（misconceptions.yaml，规格 §5.4）：progress.yaml 里那份
  // 旧副本（夹具里写着「把赋值当成相等」）不再进 payload——双落点只会带来不同步
  assert.deepEqual(subject.misconceptions, []);
  assert.deepEqual(subject.misconception_library, []);
  assert.deepEqual(subject.misconception_issues, []);
  assert.deepEqual(subject.order, { 变量: 0, 函数: 1 });
  // 依赖分层：变量是根（0 层），函数在它后面（1 层），levels 是总层数
  assert.deepEqual(subject.nodes.map((node) => node.level), [0, 1]);
  assert.equal(subject.levels, 2);
});

/* ── 旧六档 → 新三档 ──────────────────────────────────────────────────── */

/** 每个节点一个旧词表状态；期望值抄自目标态规格 §5.2，不是从实现里算出来的。 */
const TIER_CASES = [
  { id: '甲', legacy: '未开始', tier: '未开始' },
  { id: '乙', legacy: '学习中', tier: '学习中' },
  { id: '丙', legacy: '初步理解', tier: '学习中' },
  { id: '丁', legacy: '能独立应用', tier: '已学完' },
  { id: '戊', legacy: '需要复习', tier: '已学完' },
  { id: '己', legacy: '已通过项目验证', tier: '已学完' },
];

function tierWorkspace() {
  const nodes = TIER_CASES.map(({ id, legacy }) => `  - id: ${id}\n    title: ${id}\n    status: ${legacy}\n`);
  nodes.push('  - id: 庚\n    title: 庚\n    status: 没见过的词\n');
  nodes.push('  - id: 辛\n    title: 辛\n');
  return makeWorkspace(subjectTree('demo', {
    'subject.yaml': 'slug: demo\nname: 档位\n',
    'curriculum.yaml': `nodes:\n${nodes.join('')}`,
    // 甲 在大纲里是「未开始」，进度里改成「初步理解」：progress 覆盖大纲
    'progress.yaml': 'nodes:\n  甲:\n    status: 初步理解\n',
  }));
}

test('旧六档逐条映射到三档，两个来源的优先级也钉住', () => {
  const { workspace } = tierWorkspace();
  const [subject] = readLibrary({ workspace }).subjects;
  const byId = new Map(subject.nodes.map((node) => [node.id, node]));

  for (const { id, legacy, tier } of TIER_CASES) {
    if (id === '甲') continue; // 甲 被 progress 覆盖，单独断言
    assert.equal(byId.get(id).tier, tier, `${id}（${legacy}）应当映射成 ${tier}`);
    assert.equal(byId.get(id).raw_status, legacy, `${id} 的原始状态要原样留在 raw_status 里`);
  }
  assert.equal(byId.get('甲').raw_status, '初步理解');
  assert.equal(byId.get('甲').tier, '学习中', 'progress.yaml 压过大纲里的初始快照');
  // 不认识的词退回「未开始」，绝不静默当成学会了
  assert.equal(byId.get('庚').tier, '未开始');
  assert.equal(byId.get('庚').raw_status, '没见过的词');
  // 两个来源都没写状态时，按未开始算
  assert.equal(byId.get('辛').tier, '未开始');
  assert.equal(byId.get('辛').raw_status, '未开始');
});

test('stats 只数三档，continue_node 按「学习中 → 未开始 → 最后一个」挑', () => {
  const { workspace } = tierWorkspace();
  const [subject] = readLibrary({ workspace }).subjects;

  assert.deepEqual(subject.stats, { 未开始: 2, 学习中: 3, 已学完: 3 });
  assert.deepEqual(Object.keys(subject.stats), ['未开始', '学习中', '已学完']);
  // 甲 是第一个「学习中」
  assert.equal(subject.continue_node, '甲');
});

test('没有学习中的节点就挑第一个未开始；全学完则回到最后一个', () => {
  const allNew = makeWorkspace(subjectTree('demo', {
    'subject.yaml': 'slug: demo\nname: 全新\n',
    'curriculum.yaml': ['nodes:', '  - id: 甲', '    title: 甲', '  - id: 乙', '    title: 乙', ''].join('\n'),
  }));
  assert.equal(readLibrary({ workspace: allNew.workspace }).subjects[0].continue_node, '甲');

  const allDone = makeWorkspace(subjectTree('demo', {
    'subject.yaml': 'slug: demo\nname: 学完\n',
    'curriculum.yaml': [
      'nodes:',
      '  - id: 甲',
      '    title: 甲',
      '    status: 能独立应用',
      '  - id: 乙',
      '    title: 乙',
      '    status: 已通过项目验证',
      '',
    ].join('\n'),
  }));
  const [subject] = readLibrary({ workspace: allDone.workspace }).subjects;
  assert.deepEqual(subject.stats, { 未开始: 0, 学习中: 0, 已学完: 2 });
  assert.equal(subject.continue_node, '乙');
});

/* ── 锚点四态 ─────────────────────────────────────────────────────────── */

const ANCHOR_MD = [
  '# 锚点',
  '',
  '::: quiz 理解 锚点：精确命中',
  ':::',
  '',
  '::: quiz 改造 锚点：只差  空白',
  ':::',
  '',
  '::: quiz 排错 锚点：多  匹配',
  ':::',
  '',
  '::: quiz 应用 锚点：查无此锚',
  ':::',
  '',
  '::: quiz 理解 锚点：多匹配',
  ':::',
  '',
  '::: quiz 理解 锚点：两边空白',
  ':::',
  '',
].join('\n');

const ANCHOR_POOL = {
  '精确命中': [{ q: '精确', answer: 'a', criteria: 'c' }],
  '只差 空白': [{ q: '只差', answer: 'a', criteria: 'c' }],
  '多 匹配': [{ q: '多', answer: 'a', criteria: 'c' }],
  多匹配: [{ q: '多2', answer: 'a', criteria: 'c' }],
  ' 两边空白 ': [{ q: '空白', answer: 'a', criteria: 'c' }],
  没人声明: [{ q: '孤儿', answer: 'a', criteria: 'c' }],
};

function anchorWorkspace() {
  return makeWorkspace(subjectTree('demo', {
    'subject.yaml': 'slug: demo\nname: 锚点\n',
    'curriculum.yaml': 'nodes:\n  - id: 变量\n    title: 变量\n',
    'lessons/1-变量.md': ANCHOR_MD,
    'lessons/1-变量.quiz.json': ANCHOR_POOL,
  }));
}

test('锚点四态各有结论，多匹配绝不静默取第一个', () => {
  const { workspace } = anchorWorkspace();
  const [subject] = readLibrary({ workspace }).subjects;
  const anchors = subject.nodes[0].anchors;

  // 键在题库里的行号由 lib/core/anchors.ts 按 **JSON 的真实位置**算；这里的题库是
  // 手写常量，没有原文可查，所以行号统一兜底成 1。逐字相等的那几条用 candidates 带上
  // 候选键的行号与题数——读端想显示「题库：<键>（N 题）」就有得显示。
  assert.deepEqual(anchors, [
    // 逐字命中题库键 → resolved
    { text: '精确命中', level: '理解', line: 3, resolution: 'resolved', keys: ['精确命中'],
      candidates: [{ key: '精确命中', line: 1, count: 1 }] },
    // 只差空白、且题库里只有一个候选 → stale（题库改过词，正文还没跟上）
    { text: '只差  空白', level: '改造', line: 6, resolution: 'stale', keys: ['只差 空白'],
      candidates: [{ key: '只差 空白', line: 1, count: 1 }] },
    // 归一化后有两个候选 → ambiguous，两个都报出来，让界面去问人
    { text: '多  匹配', level: '排错', line: 9, resolution: 'ambiguous', keys: ['多 匹配', '多匹配'],
      candidates: [{ key: '多 匹配', line: 1, count: 1 }, { key: '多匹配', line: 1, count: 1 }] },
    // 题库里根本没有 → missing
    { text: '查无此锚', level: '应用', line: 12, resolution: 'missing', keys: [], candidates: [] },
    // 逐字命中优先于归一化：条文相同就是 resolved，即使归一化后会有歧义
    { text: '多匹配', level: '理解', line: 15, resolution: 'resolved', keys: ['多匹配'],
      candidates: [{ key: '多匹配', line: 1, count: 1 }] },
    // 题库键首尾的空白不算差异（两边都过 Python 的 strip）
    { text: '两边空白', level: '理解', line: 18, resolution: 'resolved', keys: [' 两边空白 '],
      candidates: [{ key: ' 两边空白 ', line: 1, count: 1 }] },
  ]);

  const ambiguous = anchors.find((anchor) => anchor.resolution === 'ambiguous');
  assert.equal(ambiguous.keys.length, 2, 'ambiguous 要把所有候选都报出来，不能只留第一个');
});

test('正文里没声明的题库键进 orphan_keys，顺序按码位', () => {
  const { workspace } = anchorWorkspace();
  const [subject] = readLibrary({ workspace }).subjects;
  assert.deepEqual(subject.nodes[0].orphan_keys, ['没人声明']);
  // orphans 与它同源，另带题数——这是收编前**没有任何消费方**的那份结论
  assert.deepEqual(subject.nodes[0].orphans, [{ key: '没人声明', line: 1, count: 1 }]);
});

/* ── 题型：未知题型带题库文件与行号，旧题库零问题 ─────────────────────── */

test('payload 里的 question_kinds：未知题型带题库文件与真实行号，旧题库零问题', () => {
  // 旧题库（不写 kind）零问题
  const clean = anchorWorkspace();
  assert.deepEqual(readLibrary({ workspace: clean.workspace }).subjects[0].nodes[0].question_kinds, []);

  const poolRaw = [
    '{',
    '  "精确命中": [',
    '    { "kind": "选择题", "q": "题" }',
    '  ]',
    '}',
    '',
  ].join('\n');
  const bad = makeWorkspace(subjectTree('demo', {
    'subject.yaml': 'slug: demo\nname: 题型\n',
    'curriculum.yaml': 'nodes:\n  - id: 变量\n    title: 变量\n',
    'lessons/1-变量.md': '# 变量\n\n::: quiz 理解 锚点：精确命中\n:::\n',
    'lessons/1-变量.quiz.json': poolRaw,
  }));
  const [subject] = readLibrary({ workspace: bad.workspace }).subjects;
  const issues = subject.nodes[0].question_kinds;
  assert.equal(issues.length, 1);
  assert.equal(issues[0].file, '1-变量.quiz.json', '报的是题库文件名（与 pool-shape 同一口径）');
  assert.equal(issues[0].line, 3, '行号指向那道题在 JSON 原文里的位置');
  assert.equal(issues[0].code, 'unknown-kind');
  assert.match(issues[0].message, /不在词表里/);
  // 题型问题不连坐锚点四态：锚点照样 resolved
  assert.equal(subject.nodes[0].anchors[0].resolution, 'resolved');
});

/* ── 坏数据当场抛错 ───────────────────────────────────────────────────── */

test('大纲与题库的坏数据当场抛错，不静默降级成空值', () => {
  const badNodes = makeWorkspace(subjectTree('demo', {
    'subject.yaml': 'slug: demo\nname: 坏大纲\n',
    'curriculum.yaml': 'nodes: 不是列表\n',
  }));
  assert.throws(() => readLibrary({ workspace: badNodes.workspace }), /nodes 不是列表/);

  const badPool = makeWorkspace(subjectTree('demo', {
    'subject.yaml': 'slug: demo\nname: 坏题库\n',
    'curriculum.yaml': 'nodes:\n  - id: 变量\n    title: 变量\n',
    'lessons/1-变量.md': '# 变量\n',
    'lessons/1-变量.quiz.json': '{ 这不是 JSON',
  }));
  assert.throws(() => readLibrary({ workspace: badPool.workspace }), /题库不是合法 JSON/);

  const badEdge = makeWorkspace(subjectTree('demo', {
    'subject.yaml': 'slug: demo\nname: 坏边\n',
    'curriculum.yaml': [
      'nodes:',
      '  - id: 变量',
      '    title: 变量',
      'edges:',
      '  - from: 变量',
      '',
    ].join('\n'),
  }));
  assert.throws(() => readLibrary({ workspace: badEdge.workspace }), /缺少 from\/to/);
});

test('#291 misconceptions.yaml 顶层写成映射时当场说清形状，不再一路带到 .forEach', () => {
  const badShape = makeWorkspace(subjectTree('math-analysis-1', {
    ...minimalSubject(),
    'misconceptions.yaml': 'items: []\n',
  }));
  // 以前这里盲 cast 成数组，错被推迟到读取端的 `.forEach`，报错只说
  // 「misconceptionRaw.forEach is not a function」——看不出是哪个文件、该改成什么
  assert.throws(
    () => readLibrary({ workspace: badShape.workspace }),
    /misconceptions\.yaml 顶层必须是 YAML 列表，这里读到的是映射（顶层键：items）/,
  );
  assert.throws(() => readLibrary({ workspace: badShape.workspace }), /没有记录时写 \[\]/);

  // 开隔离时点名那一门，错误原样带出来
  const payload = readLibrary({ workspace: badShape.workspace, isolateBrokenSubjects: true });
  assert.deepEqual(payload.subjects, []);
  assert.deepEqual(payload.unreadable.map((item) => item.dir), ['math-analysis-1']);
  assert.match(payload.unreadable[0].error, /顶层必须是 YAML 列表/);

  // 空文件 / 只有注释不是坏形状：与「缺失」同义，给空清单
  const commentary = makeWorkspace(subjectTree('demo', {
    ...minimalSubject(),
    'misconceptions.yaml': '# 还没有记录\n',
  }));
  assert.deepEqual(readLibrary({ workspace: commentary.workspace }).subjects[0].misconceptions, []);
});

test('缺失的可选文件一律给空值，不让整份 payload 崩掉', () => {
  const { workspace } = makeWorkspace(subjectTree('demo', {
    'subject.yaml': 'slug: demo\nname: 只有大纲\n',
    'curriculum.yaml': 'nodes:\n  - id: 变量\n    title: 变量\n',
  }));
  const [subject] = readLibrary({ workspace }).subjects;

  assert.equal(subject.name, '只有大纲');
  assert.equal(subject.created_at, '');
  assert.equal(subject.updated_at, '');
  assert.equal(subject.project, '');
  assert.deepEqual(subject.mission, { title: '', sections: {} });
  assert.deepEqual(subject.glossary, []);
  assert.equal(subject.resources_md, '');
  assert.deepEqual(subject.reference, []);
  assert.match(subject.reference_version, /^[0-9a-f]{16}$/, '空目录也要有版本号，不能是空串');
  assert.deepEqual(subject.records, []);
  assert.equal(subject.nodes[0].lesson_md, '');
  assert.equal(subject.nodes[0].lesson, '');
  assert.equal(subject.nodes[0].number, '');
  assert.equal(subject.nodes[0].lab, null);
  assert.deepEqual(subject.nodes[0].anchors, []);
  assert.deepEqual(subject.nodes[0].orphan_keys, []);
  assert.deepEqual(subject.nodes[0].pool, {});
});
