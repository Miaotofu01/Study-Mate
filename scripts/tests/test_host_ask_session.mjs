/* 验收 #105 · 建答疑会话：宿主半那条路由 + 标题的拼法与识别（`lib/ask/session.ts`）
   ────────────────────────────────────────────────────────────────────────
   这条套件走 #102 Testing Decisions 的第二条缝：**宿主半 + 假 ctx**（先例
   `test_host_qa_preset.mjs`、`test_skill_visibility.mjs`；#79 那条 `test_host_ask_route.mjs`
   已随 #107 退役）。真宿主的 `agentPresets.mount` 与
   `agents.create` 认不认这条调用序列，只有在真 DSH 里才证得了（spec 已接受这个口径）；这里
   钉的是我们能钉的那一半：

     · 建会话真的带了 `meta.agentPreset = 'qa'`（答疑预设）与当前工作区当 cwd；
     · 建会话真的带了 `agentOptions = {provider, model}`（部署默认模型）——少了它，真宿主里
       会话建得起来、学生一按发送就抛 `has no provider/model`（实测踩过，见本套件末三条）；
     · `setup` 里真的 `mount` 了预设（顺序：resolve → acquireScope → create(setup: mount)）；
     · 标题拼成「答疑 · 科目 · 节点」并交给 `ctx.sessionTitle.rename`；
     · 共享记忆**注入一条且只注入一次**（多条消息就是重复注入），而且注入的**只有画像三节**——
       `积累` 是角色干活用的，学生提问时它一个字都不该进上下文（#190）；
     · 没有可用模型 / 没有部署默认模型时**一条会话都不建**、如实说明；
     · 宿主没挂 `sessionTitle` 时如实降级（`renamed:false`，会话照样建起来）；
     · 预设读不到 / 会话服务不在 → 走 `lib/route-envelope.ts` 的唯一信封；
     · 路由：路径在 `/api/studymate` 命名空间下、坏请求体 400、没工作区 500、没模型 503。

   数据现造现弃（ADR-0009）：工作区是临时目录，会话是假 agents 记下来的对象。
   ──────────────────────────────────────────────────────────────────────── */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';

import {
  ASK_SESSION_PREFIX, ASK_SESSION_SEP, QA_AGENT_PRESET, QA_SESSION_PATH,
  isAskSessionTitle, openAskSession, registerAskSessionRoute, titleForAskSession,
} from '../../lib/ask/index.ts';

/* ── 临时工作区 ────────────────────────────────────────────────────────── */

const TEMPS = [];
after(() => { for (const dir of TEMPS) fs.rmSync(dir, { recursive: true, force: true }); });

/** 一份像样的共享记忆：画像三节里两节有内容，`积累` 里那条用词（`fish 脾气`）在画像节里一次都不
    出现，所以「注入文本里没有它」这条否定断言不会因为共用词而假阳性。 */
const MEMORY_YAML = [
  '我是谁:',
  '  各领域当前水平: [网络入门]',
  '',
  '教学偏好:',
  '  有效的讲法: 先给结论再给为什么。',
  '',
  '积累:',
  '  fish 脾气: 这台机器上 fish 不吃双横线。',
  '',
].join('\n');

/** 注入的期望值**手写**（不从模块算）：画像三节里**有内容**的那两节，按白名单顺序原样接起来。
    第三份 `学习习惯` 这次没写——缺节就不进投影，注入的不是一堆空壳。 */
const MEMORY_INJECTED = [
  '我是谁:',
  '  各领域当前水平: [网络入门]',
  '',
  '教学偏好:',
  '  有效的讲法: 先给结论再给为什么。',
].join('\n');

/** #191 科目记忆：**只对这门课成立**的做法与事实（科目目录下那份 `MEMORY.yaml`）。它和共享
    记忆一样永不进任何上下文，所以每个夹具工作区都真写一份**带内容**的进去——否定断言于是
    处在「盘上真有一份科目记忆」的状态里，而不是靠「没人读它」。用词（`/tmp/lab-probe`）
    在共享记忆里一次都不出现，否定断言不会因为共用词而假阳性。 */
const SUBJECT_MEMORY_YAML = [
  '# 科目记忆 —— 只对这门课成立的做法与事实。',
  '#',
  '积累:',
  '  演示环境: 这门课的 lab 要在 /tmp/lab-probe 下跑。',
  '',
].join('\n');

const SUBJECT_MEMORY_FRAGMENTS = ['科目记忆', '演示环境', '/tmp/lab-probe'];

/** 旧格式（2.0.x 前，`##` 分节 + bullet）的共享记忆：内容与 `MEMORY_YAML` 同一份画像。
    2.0.4 审计后读侧补了旧格式兜底（只有在 `MEMORY.yaml` 缺席时才读它），见 `lib/memory-file.ts`。 */
const LEGACY_MEMORY_MD = [
  '## 我是谁',
  '- 各领域当前水平：网络入门',
  '',
  '## 教学偏好',
  '- 有效的讲法：先给结论再给为什么。',
  '',
  '## 积累',
  '- fish 脾气：这台机器上 fish 不吃双横线。',
  '',
].join('\n');

/** 旧格式兜底读出来的注入文本：转换后键与内容原样，形状与新格式的投影一致。 */
const LEGACY_MEMORY_INJECTED = [
  '我是谁:',
  '  各领域当前水平: 网络入门',
  '',
  '教学偏好:',
  '  有效的讲法: 先给结论再给为什么。',
].join('\n');

/** `onlyOld`：只写改名前的那份文件——2.0.4 起走**旧格式兜底**，注入的仍是画像三节。
    `memory`：换一份记忆文本（例如「只有 `积累`」那种没有画像内容的文件）。
    `subjectMemory`：换一份科目记忆的文本（`null` = 这份工作区里没有科目记忆）。 */
function makeWorkspace({ withMemory = true, onlyOld = false, memory = MEMORY_YAML, subjectMemory = SUBJECT_MEMORY_YAML } = {}) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'studymate-qa-session-'));
  TEMPS.push(root);
  const workspace = path.join(root, 'ws');
  fs.mkdirSync(path.join(workspace, '.learning'), { recursive: true });
  if (withMemory) fs.writeFileSync(path.join(workspace, '.learning', 'MEMORY.yaml'), memory);
  if (onlyOld) fs.writeFileSync(path.join(workspace, '.learning', 'MEMORY.md'), LEGACY_MEMORY_MD);
  if (subjectMemory !== null) {
    const subjectDir = path.join(workspace, '.learning', 'subjects', 'demo');
    fs.mkdirSync(subjectDir, { recursive: true });
    fs.writeFileSync(path.join(subjectDir, 'MEMORY.yaml'), subjectMemory);
  }
  return { root, workspace };
}

/* ── 假宿主半：预设注册表 / agents / sessionTitle / llm ─────────────────── */

/** 记下每一次调用的假 ctx 服务。 */
function fakeHost({ memory = MEMORY_YAML, preset = { id: QA_AGENT_PRESET }, failResolve = null, withTitle = true, withAgents = true, withDefaultModel = true, selection = { provider: 'fake-provider', model: 'fake-model' } } = {}) {
  const calls = { resolve: [], acquireScope: [], create: [], mount: [], disposeScope: 0, inject: [], rename: [], currentSelection: [] };
  const messages = [];
  const created = new Map();
  const handle = {
    agent: {
      session: { id: 'pending' },
      inject: (message) => { messages.push(message); calls.inject.push(message); },
      dispose: () => { throw new Error('路由不许 dispose 刚建好的会话'); },
    },
  };
  const agentPresets = {
    resolve: async (id) => {
      calls.resolve.push(id);
      if (failResolve) throw new Error(failResolve);
      return preset;
    },
    acquireScope: async (id) => {
      calls.acquireScope.push(id);
      return { key: 'fake-scope-' + id, async [Symbol.asyncDispose]() { calls.disposeScope += 1; } };
    },
    mount: async (agentCtx, id) => { calls.mount.push({ agentCtx, id }); },
  };
  const agents = withAgents ? {
    create: async (options) => {
      calls.create.push(options);
      created.set(options.sessionId, handle);
      return handle;
    },
    get: (id) => created.get(id),
  } : null;
  const sessionTitle = withTitle ? {
    rename: (session, title) => { calls.rename.push({ session, title }); return { title }; },
  } : null;
  const agentDefaultModel = withDefaultModel ? {
    currentSelection: () => { calls.currentSelection.push(true); return selection; },
  } : null;
  return {
    agentPresets, agents, sessionTitle, agentDefaultModel, calls, messages, handle,
    llm: { listProviders: () => [{ id: 'fake-provider' }] },
  };
}

/** 一份完整的 deps：把假服务与工作区拼起来。 */
function depsFor(workspace, host, overrides = {}) {
  return {
    workspace,
    agentPresets: host.agentPresets,
    agents: host.agents,
    sessionTitle: host.sessionTitle,
    agentDefaultModel: host.agentDefaultModel,
    llm: host.llm,
    createId: () => 'studymate-qa-fixed',
    ...overrides,
  };
}

/* ══ 标题：拼法与识别（纯函数） ═══════════════════════════════════════════ */

test('#105 标题：三段拼成「答疑 · 科目 · 节点」，缺哪节就少写哪节', () => {
  assert.equal(titleForAskSession('网络', '子网与掩码'), `答疑${ASK_SESSION_SEP}网络${ASK_SESSION_SEP}子网与掩码`);
  assert.equal(titleForAskSession('网络', ''), `答疑${ASK_SESSION_SEP}网络`);
  assert.equal(titleForAskSession('', '子网与掩码'), `答疑${ASK_SESSION_SEP}子网与掩码`);
  assert.equal(titleForAskSession('', ''), ASK_SESSION_PREFIX);
  assert.equal(titleForAskSession(undefined, undefined), ASK_SESSION_PREFIX);
  // 两端空白裁掉、内部换行折成空格：标题是单行文本，分隔符不许被空白撑出空节
  assert.equal(titleForAskSession('  网络  ', ' 子网 \n 与掩码 '), `答疑${ASK_SESSION_SEP}网络${ASK_SESSION_SEP}子网 与掩码`);
  assert.equal(titleForAskSession('网络', '   '), `答疑${ASK_SESSION_SEP}网络`);
});

test('#105 识别：只认「答疑」这个前缀，不认别的以它开头的标题', () => {
  assert.equal(isAskSessionTitle(titleForAskSession('网络', '子网与掩码')), true);
  assert.equal(isAskSessionTitle(titleForAskSession('网络', '')), true);
  assert.equal(isAskSessionTitle(ASK_SESSION_PREFIX), true);
  // 「答疑解惑」不是我们那套；项目名恰好以「答疑」开头也不是（客户端那条判据用的是 title）
  assert.equal(isAskSessionTitle('答疑解惑'), false);
  assert.equal(isAskSessionTitle('答疑解'), false);
  assert.equal(isAskSessionTitle('问答 · 网络'), false);
  assert.equal(isAskSessionTitle('学习 · 网络'), false);
  // `title` 是可缺的（宿主还没投影出持久标题）：认不出来就是「没有上一段会话」，不是崩
  assert.equal(isAskSessionTitle(undefined), false);
  assert.equal(isAskSessionTitle(null), false);
  assert.equal(isAskSessionTitle(''), false);
});

/* ══ 建会话：按答疑预设、带 cwd、标题、共享记忆 ═════════════════════════ */

test('#105 建会话：resolve(qa) → acquireScope → create(带预设 id 与 cwd) → setup 里 mount', async () => {
  const { workspace } = makeWorkspace();
  const host = fakeHost();
  const view = await openAskSession(depsFor(workspace, host), { subject: '网络', node: '子网与掩码' });

  assert.equal(view.ok, true, JSON.stringify(view));
  assert.equal(view.available, true);
  assert.equal(view.sessionId, 'studymate-qa-fixed');

  // 预设：先解析成 id，再租 revision，再在 setup 里挂上
  assert.deepEqual(host.calls.resolve, [QA_AGENT_PRESET]);
  assert.deepEqual(host.calls.acquireScope, [QA_AGENT_PRESET]);
  // setup 是「组装」那一步：宿主发布 agent 之前跑它。假 agents 不替宿主调，这里自己调一次
  assert.equal(host.calls.mount.length, 0);
  assert.equal(host.calls.create.length, 1);
  const options = host.calls.create[0];
  assert.equal(options.sessionId, 'studymate-qa-fixed');
  // ★ 这就是「按答疑预设跑」的全部证据：meta.agentPreset（durable media）与 mount 的 id
  assert.deepEqual(options.meta, { cwd: workspace, agentPreset: QA_AGENT_PRESET });
  // ★ 会话的 provider/model 只能在这儿给：程序化建会话不经过客户端的模型选择。
  //   少了这个字段，真宿主里 agent 会在第一次请求时抛「has no provider/model」（实测踩过）。
  assert.deepEqual(options.agentOptions, { provider: 'fake-provider', model: 'fake-model' });
  // 载荷的**键**也要逐个对上参考实现（宿主的 `createWebhookSession`）：`sessionId / meta /
  // agentOptions / setup`。少一个字段的代价实测过——漏掉 `agentOptions` 时会话照样建得出来，
  // 一按发送才报「has no provider/model」；多出来的键宿主不认识，同样不要。
  // 字段清单的出处是 docs/规范/工程约束.md §三「宿主契约」；真宿主在场时的漂移检查在
  // `scripts/tests/test_dsh_contract.mjs`（按需跑：`npm run test:dsh-contract`）。
  assert.deepEqual(Object.keys(options).sort(), ['agentOptions', 'meta', 'sessionId', 'setup'],
    'agents.create 的载荷键变了：参考实现那四个一个都不能少，也不该多');
  assert.equal(host.calls.currentSelection.length, 1, '默认模型要现取一次');
  assert.equal(typeof options.setup, 'function');
  // setup 真的挂了预设（不是只写在 meta 里），而且挂的就是解析出来的那个 id
  await options.setup({ scoped: true });
  assert.equal(host.calls.mount.length, 1);
  assert.equal(host.calls.mount[0].id, QA_AGENT_PRESET);

  // 标题：拼法写进回执，且真的交给宿主的 sessionTitle 服务（宿主半没有 ISession.rename）
  assert.equal(view.title, `答疑${ASK_SESSION_SEP}网络${ASK_SESSION_SEP}子网与掩码`);
  assert.equal(view.renamed, true);
  assert.equal(host.calls.rename.length, 1);
  assert.equal(host.calls.rename[0].title, view.title);

  // 租来的 revision 用完就还；**handle 不许被拆掉**（那会把刚建好的会话拆了）
  assert.equal(host.calls.disposeScope, 1);
});

test('#105 建会话：共享记忆注入一条且只注入一条（模型可见的消息，之后不再重复）', async () => {
  const { workspace } = makeWorkspace();
  const host = fakeHost();
  const view = await openAskSession(depsFor(workspace, host), { subject: '网络', node: '子网与掩码' });

  assert.equal(view.memoryInjected, true);
  assert.equal(host.messages.length, 1, '开张时注入的不是恰好一条：' + JSON.stringify(host.messages));
  const message = host.messages[0];
  // 形状照宿主的 createUserMessage：身份 + role + 内容块 + 来源
  assert.equal(typeof message.id, 'string');
  assert.ok(message.id.length > 0);
  assert.equal(message.role, 'user');
  // #190：注入的文本就是画像三节那一段，一字不差——不是整份文件、也不带 `积累`
  assert.deepEqual(message.content, [{ type: 'text', text: MEMORY_INJECTED }]);
  for (const fragment of ['积累', 'fish 脾气', '不吃双横线']) {
    assert.equal(message.content[0].text.includes(fragment), false,
      `注入文本里出现了「${fragment}」：${message.content[0].text}`);
  }
  assert.equal(message.source.kind, 'user');
});

test('#190 建会话：记忆里没有画像内容（只有 `积累`／空骨架）就不注入', async () => {
  // 只有 `积累`：角色攒下的干活笔记一个字都不该进学生的答疑上下文
  const only = ['积累:', '  fish 脾气: 这台机器上 fish 不吃双横线。', ''].join('\n');
  const first = makeWorkspace({ memory: only });
  const host = fakeHost();
  const view = await openAskSession(depsFor(first.workspace, host), { subject: '网络' });

  assert.equal(view.ok, true, '记忆里没画像内容不等于建不成会话');
  assert.equal(view.memoryInjected, false, '`积累` 不是可注入的内容');
  assert.equal(host.messages.length, 0);

  // 带注释的空骨架（新工作区第一次提问时的样子）：四个节名齐全、一条内容都没有 → 也不注入
  const skeleton = ['# 学习者记忆', '', '我是谁:', '  现有技能: []', '', '教学偏好:', '  有效的讲法: []', '', '积累: {}', ''].join('\n');
  const second = makeWorkspace({ memory: skeleton });
  const empty = fakeHost();
  const skeletonView = await openAskSession(depsFor(second.workspace, empty), { subject: '网络' });

  assert.equal(skeletonView.ok, true);
  assert.equal(skeletonView.memoryInjected, false, '空骨架注入进去只是一堆空壳，等于没注入');
  assert.equal(empty.messages.length, 0);
});

test('#105 建会话：共享记忆为空就不注入（不是注入一条空的）', async () => {
  const { workspace } = makeWorkspace({ withMemory: false });
  const host = fakeHost();
  const view = await openAskSession(depsFor(workspace, host), { subject: '网络' });

  assert.equal(view.ok, true);
  assert.equal(view.memoryInjected, false);
  assert.equal(host.messages.length, 0);
  // 会话照样建得起来：没有共享记忆的新工作区不是错误
  assert.equal(host.calls.create.length, 1);
});

test('#191 建会话：科目记忆一个字都不进注入（盘上那份带内容的科目记忆是活的）', async () => {
  const { workspace } = makeWorkspace();
  // 正面：盘上真有一份**带内容**的科目记忆——不然这条否定断言只是「文件不存在」
  const onDisk = fs.readFileSync(path.join(workspace, '.learning', 'subjects', 'demo', 'MEMORY.yaml'), 'utf8');
  assert.ok(onDisk.includes('/tmp/lab-probe'), '夹具要真的把科目记忆的内容写下去');

  const host = fakeHost();
  const view = await openAskSession(depsFor(workspace, host), { subject: '网络' });

  assert.equal(view.ok, true);
  assert.equal(view.memoryInjected, true, '共享记忆的画像三节照样注入');
  // 科目记忆不新增注入条目：开张仍只有共享记忆那一条
  assert.equal(host.messages.length, 1, '科目记忆被当成可注入的东西了：' + JSON.stringify(host.messages));
  for (const message of host.messages) {
    const text = message.content.map((block) => block.text ?? '').join('\n');
    for (const fragment of SUBJECT_MEMORY_FRAGMENTS) {
      assert.equal(text.includes(fragment), false,
        `注入文本里出现了科目记忆的「${fragment}」：${text}`);
    }
  }
});

test('2.0.4 迁移期 建会话：只有旧名那份文件时走旧格式兜底，注入的仍是画像三节', async () => {
  const { workspace } = makeWorkspace({ withMemory: false, onlyOld: true });
  const host = fakeHost();
  const view = await openAskSession(depsFor(workspace, host), { subject: '网络' });

  assert.equal(view.ok, true, '旧格式兜底读得到，不等于建不成会话');
  assert.equal(view.memoryInjected, true, '旧格式的画像三节要注入（2.0.4 审计后补的兜底）');
  assert.equal(host.messages.length, 1, '开张仍只注入一条');
  // 兜底读旧格式后，投影与新格式逐字同一份（`积累` 照样一个字节都不进）
  assert.deepEqual(host.messages[0].content, [{ type: 'text', text: LEGACY_MEMORY_INJECTED }]);
  for (const fragment of ['积累', 'fish 脾气', '不吃双横线']) {
    assert.equal(host.messages[0].content[0].text.includes(fragment), false,
      `注入文本里出现了「${fragment}」：${host.messages[0].content[0].text}`);
  }
  assert.equal(host.calls.create.length, 1);
});

test('#163 建会话：给了节点 id 就注入一条课件指针（agent 不用拿文件路径去猜）', async () => {
  const { workspace } = makeWorkspace();
  const host = fakeHost();
  const view = await openAskSession(depsFor(workspace, host),
    { subject: '网络', node: '子网与掩码', nodeId: 'net.mask', lesson: 'network/0003-mask.md' });

  assert.equal(view.ok, true);
  assert.equal(host.messages.length, 2, '记忆与指针各一条：' + JSON.stringify(host.messages));
  const pointer = host.messages[1];
  const text = pointer.content[0].text;
  assert.match(text, /net\.mask/);
  assert.match(text, /network\/0003-mask\.md/);
  assert.match(text, /studymate_lesson_read/);
  assert.match(text, /只认节点 id/);
  // 形状仍照宿主的 createUserMessage（身份 + role + 内容块 + 来源）
  assert.equal(typeof pointer.id, 'string');
  assert.equal(pointer.role, 'user');
  assert.deepEqual(pointer.content, [{ type: 'text', text }]);
  assert.equal(pointer.source.kind, 'user');
});

test('#163 建会话：没有可用的节点 id 就不注入指针（不是注入一条空的）', async () => {
  const { workspace } = makeWorkspace({ withMemory: false });
  for (const nodeId of [undefined, '', '   ', 'net/mask', 'net\\mask', 'net..mask', 'x'.repeat(65), 42]) {
    const host = fakeHost();
    const view = await openAskSession(depsFor(workspace, host), { subject: '网络', nodeId });
    assert.equal(view.ok, true, String(nodeId));
    assert.equal(host.messages.length, 0, `${String(nodeId)} 不该注入：` + JSON.stringify(host.messages));
  }
  // 课件路径带空白时：指针照给（id 可用），只是不写那句路标
  const host = fakeHost();
  await openAskSession(depsFor(workspace, host), { subject: '网络', nodeId: 'net.mask', lesson: 'net mask.md' });
  assert.equal(host.messages.length, 1);
  assert.match(host.messages[0].content[0].text, /net\.mask/);
  assert.doesNotMatch(host.messages[0].content[0].text, /这一课的课件/);
});

test('#105 降级：宿主没挂 sessionTitle 时不抛、也不假装改过标题', async () => {
  const { workspace } = makeWorkspace();
  const host = fakeHost({ withTitle: false });
  const view = await openAskSession(depsFor(workspace, host), { subject: '网络', node: '子网与掩码' });

  assert.equal(view.ok, true, JSON.stringify(view));
  assert.equal(view.renamed, false, '没有改名服务却说自己改过');
  // 该给的还是给：会话 id 与「标题本该长什么样」都在（客户端据此显示/落位）
  assert.equal(view.sessionId, 'studymate-qa-fixed');
  assert.equal(view.title, `答疑${ASK_SESSION_SEP}网络${ASK_SESSION_SEP}子网与掩码`);
});

/* ══ 没有可用模型：不建会话、如实说明 ═══════════════════════════════════ */

test('#105 无模型：一条会话都不建，available:false + reason（一个字的谎都不说）', async () => {
  const { workspace } = makeWorkspace();
  const host = fakeHost();
  const view = await openAskSession(
    { workspace, agentPresets: host.agentPresets, agents: host.agents, sessionTitle: host.sessionTitle, llm: undefined },
    { subject: '网络', node: '子网与掩码' },
  );

  assert.equal(view.available, false);
  assert.equal(view.ok, false);
  assert.equal(typeof view.reason, 'string');
  assert.ok(view.reason.length > 0);
  assert.equal(view.error.code, 'model-unavailable');
  assert.equal(view.error.message, view.reason);
  assert.equal(Object.hasOwn(view, 'sessionId'), false, '没有模型却建了会话');
  assert.equal(host.calls.create.length, 0, '没有模型却调了 agents.create');
  assert.equal(host.calls.resolve.length, 0, '没有模型却去解析了预设');
});

test('#105 没有部署默认模型：不建会话（别建一条一按发送就报错的死会话）', async () => {
  const { workspace } = makeWorkspace();
  const host = fakeHost({ withDefaultModel: false });
  const view = await openAskSession(depsFor(workspace, host), { subject: '网络' });

  assert.equal(view.available, false);
  assert.equal(view.ok, false);
  assert.equal(view.error.code, 'model-unavailable');
  assert.match(view.reason, /默认模型/, 'reason 要说清缺的是「默认模型」，不是含糊的「没有模型」');
  assert.equal(host.calls.create.length, 0, '没有默认模型却把会话建出来了');
  assert.equal(host.calls.resolve.length, 0, '没有默认模型却去解析了预设');
});

test('#105 默认模型是空的（provider / model 空串或不是字符串）：同样当取不到', async () => {
  for (const selection of [{ provider: '', model: 'm' }, { provider: 'p', model: '   ' }, {}, null, 'nonsense']) {
    const { workspace } = makeWorkspace();
    const host = fakeHost({ selection });
    const view = await openAskSession(depsFor(workspace, host), { subject: '网络' });
    assert.equal(view.available, false, JSON.stringify(selection));
    assert.equal(host.calls.create.length, 0, JSON.stringify(selection));
  }
  // 服务在、但没长 currentSelection（更老的宿主 / 形状不对）：同样当取不到
  for (const service of [{}, { currentSelection: 'not a function' }]) {
    const { workspace } = makeWorkspace();
    const host = fakeHost();
    host.agentDefaultModel = service;
    const view = await openAskSession(depsFor(workspace, host), { subject: '网络' });
    assert.equal(view.available, false, JSON.stringify(service));
    assert.equal(host.calls.create.length, 0, JSON.stringify(service));
  }
});

test('#105 默认模型带 reasoningEffort：原样带进 agentOptions（站上学生选的那一档）', async () => {
  const { workspace } = makeWorkspace();
  const host = fakeHost({ selection: { provider: 'p', model: 'm', reasoningEffort: 'high' } });
  const view = await openAskSession(depsFor(workspace, host), { subject: '网络' });

  assert.equal(view.ok, true, JSON.stringify(view));
  assert.deepEqual(host.calls.create[0].agentOptions, { provider: 'p', model: 'm', reasoningEffort: 'high' });
});

test('#105 取默认模型时服务抛错：当取不到，不把异常漏出去', async () => {
  const { workspace } = makeWorkspace();
  const host = fakeHost();
  host.agentDefaultModel = { currentSelection: () => { throw new Error('boom'); } };
  const view = await openAskSession(depsFor(workspace, host), { subject: '网络' });

  assert.equal(view.available, false);
  assert.equal(view.error.code, 'model-unavailable');
  assert.equal(host.calls.create.length, 0);
});

/* ══ 建不出来时走唯一信封 ═══════════════════════════════════════════════ */

test('#105 预设读不到：preset-unavailable 信封 + 能照做的一句话，不建会话', async () => {
  const { workspace } = makeWorkspace();
  const host = fakeHost({ failResolve: 'no such preset' });
  const view = await openAskSession(depsFor(workspace, host), { subject: '网络' });

  assert.equal(view.ok, false);
  assert.equal(view.available, true);
  assert.equal(view.error.code, 'preset-unavailable');
  assert.match(view.error.message, /答疑模式/);
  assert.equal(host.calls.create.length, 0);
});

test('#105 会话服务不在：session-create-failed，不假装建成了', async () => {
  const { workspace } = makeWorkspace();
  const host = fakeHost({ withAgents: false });
  const view = await openAskSession(depsFor(workspace, host), { subject: '网络' });

  assert.equal(view.ok, false);
  assert.equal(view.error.code, 'session-create-failed');
  assert.equal(Object.hasOwn(view, 'sessionId'), false);
});

test('#105 agents.create 抛错：session-create-failed，且租来的 revision 照样还掉', async () => {
  const { workspace } = makeWorkspace();
  const host = fakeHost();
  const deps = depsFor(workspace, host, {
    agents: { create: async () => { throw new Error('preset mount failed'); }, get: () => undefined },
  });
  const view = await openAskSession(deps, { subject: '网络' });

  assert.equal(view.ok, false);
  assert.equal(view.error.code, 'session-create-failed');
  assert.match(view.error.message, /preset mount failed/);
  assert.equal(host.calls.disposeScope, 1, '创建失败时把租来的预设 revision 漏掉了');
});

/* ══ 路由：注册形状、状态码、信封 ═══════════════════════════════════════ */

const DSH_HOME = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'studymate-qa-home-'));
TEMPS.push(DSH_HOME);
let routeWorkspace = '';

before(() => {
  routeWorkspace = makeWorkspace().workspace;
  // YAML 的双引号标量里反斜杠是转义符：Windows 路径直接插值会被读坏（`\U` 之类），
  // 用 JSON.stringify 生成合法的双引号标量（JSON 的字符串转义是 YAML 双引号的子集）。
  fs.writeFileSync(path.join(DSH_HOME, 'studymate-config.yaml'), `workspace: ${JSON.stringify(routeWorkspace)}\n`);
  process.env.DSH_HOME = DSH_HOME;
});

/**
 * 假 ctx：`inject(['connection'])` 立刻回调，`effect` 立刻执行（与宿主同一时机）。
 * 问答域现在只注册建会话这一条路由（旧 `/ask` 那条已由 #107 退役）。
 */
function fakeCtx({ host = fakeHost() } = {}) {
  const routes = [];
  const child = {
    connection: { fetch: { register: (route) => { routes.push(route); return route; } } },
    effect: (fn) => { const dispose = fn(); return () => { if (typeof dispose === 'function') dispose(); }; },
    get: (name) => (name === 'agents' ? host.agents
      : name === 'sessionTitle' ? host.sessionTitle
        : name === 'agentDefaultModel' ? host.agentDefaultModel
          : name === 'agentPresets' ? host.agentPresets
            : name === 'llm' ? host.llm
              : undefined),
  };
  const ctx = {
    agentPresets: host.agentPresets,
    inject: (names, handler) => { assert.deepEqual(names, ['connection']); handler(child); },
  };
  return { ctx, routes, child };
}

test('#105 路由：POST /api/studymate/qa/session 挂在 /api/studymate 命名空间下', async () => {
  const host = fakeHost();
  // 问答域唯一的注册入口（#107 之后它只挂这一条路由；「旧路由没注册」由
  // `test_ask_retirement.mjs` 从注册表那一侧断言）
  const { ctx, routes } = fakeCtx({ host });
  registerAskSessionRoute(ctx);

  assert.equal(routes.length, 1);
  assert.equal(routes[0].path, QA_SESSION_PATH);
  assert.equal(routes[0].path, '/api/studymate/qa/session');
  assert.deepEqual(routes[0].methods, ['POST']);
  assert.equal(routes[0].requestBody, 'buffered');

  const response = await routes[0].fetch(new Request('http://localhost' + QA_SESSION_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ subject: '网络', node: '子网与掩码' }),
  }));
  assert.equal(response.status, 200);
  const view = await response.json();
  assert.equal(view.ok, true, JSON.stringify(view));
  // 路由自己造 id（`studymate-qa-<uuid>`）：只要它是那条被建出来的会话的 id
  assert.match(view.sessionId, /^studymate-qa-/);
  assert.equal(host.calls.create[0].sessionId, view.sessionId);
  assert.equal(view.title, `答疑${ASK_SESSION_SEP}网络${ASK_SESSION_SEP}子网与掩码`);
  assert.equal(view.memoryInjected, true);
});

test('#105 路由：坏请求体 400、没工作区 500、没模型 503——每种都是同一个信封', async () => {
  const { registerAskSessionRoute } = await import('../../lib/ask/session.ts');
  const { ctx, routes } = fakeCtx({ host: fakeHost() });
  registerAskSessionRoute(ctx);

  const bad = await routes[0].fetch(new Request('http://localhost' + QA_SESSION_PATH, { method: 'POST', body: 'not json' }));
  assert.equal(bad.status, 400);
  const badBody = await bad.json();
  assert.equal(badBody.ok, false);
  assert.equal(badBody.error.code, 'body-invalid');
  assert.equal(badBody.available, true);

  // 没有工作区：DSH_HOME 指向一个没有配置的目录
  const emptyHome = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'studymate-qa-nohome-'));
  TEMPS.push(emptyHome);
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = emptyHome;
  try {
    const missing = await routes[0].fetch(new Request('http://localhost' + QA_SESSION_PATH, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    }));
    assert.equal(missing.status, 500);
    const missingBody = await missing.json();
    assert.equal(missingBody.ok, false);
    assert.equal(missingBody.error.code, 'workspace-missing');
  } finally {
    process.env.DSH_HOME = previous;
  }

  // 没有可用模型：一张会话都不建，503 + available:false（面板据此显示警示块）
  const noModel = fakeHost({ withTitle: false });
  noModel.llm = undefined;
  const { ctx: noModelCtx, routes: noModelRoutes } = fakeCtx({ host: noModel });
  registerAskSessionRoute(noModelCtx);
  const unavailable = await noModelRoutes[0].fetch(new Request('http://localhost' + QA_SESSION_PATH, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ subject: '网络' }),
  }));
  assert.equal(unavailable.status, 503);
  const view = await unavailable.json();
  assert.equal(view.available, false);
  assert.equal(view.ok, false);
  assert.ok(typeof view.reason === 'string' && view.reason.length > 0);
  assert.equal(noModel.calls.create.length, 0, '没有模型却把会话建出来了');

  // 有模型、但没有部署默认模型：同样 503（这条专钉路由把 `agentDefaultModel` 转交进去了——
  // 漏了它，路由会返回 200 而真宿主里会话是死的）
  const noDefault = fakeHost({ withDefaultModel: false });
  const { ctx: noDefaultCtx, routes: noDefaultRoutes } = fakeCtx({ host: noDefault });
  registerAskSessionRoute(noDefaultCtx);
  const noDefaultResponse = await noDefaultRoutes[0].fetch(new Request('http://localhost' + QA_SESSION_PATH, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ subject: '网络' }),
  }));
  assert.equal(noDefaultResponse.status, 503);
  const noDefaultView = await noDefaultResponse.json();
  assert.equal(noDefaultView.available, false);
  assert.equal(noDefaultView.error.code, 'model-unavailable');
  assert.equal(noDefault.calls.create.length, 0, '没有默认模型却把会话建出来了');
});

test('#367 路由：未预期异常 500 回固定文案、保留 available:true，原始 message 只进日志', async () => {
  const host = fakeHost();
  const { ctx, routes } = fakeCtx({ host });
  registerAskSessionRoute(ctx);

  // Proxy 在取任意属性时抛带本机绝对路径的 Error：`openAskSession` 首行拼标题取
  // `input.subject` 时抛，正好落在路由 catch。
  const secretBody = new Proxy({}, {
    get(target, prop) {
      // `then` 放行：await 做 thenable 探测会读它；全量抛错会被 `.catch(() => null)` 归成坏请求。
      if (prop === 'then') return undefined;
      throw new Error('EACCES: C:\\secret\\workspace\\x.json');
    },
  });
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => { warnings.push(args); };
  try {
    const response = await routes[0].fetch({ method: 'POST', json: async () => secretBody });
    assert.equal(response.status, 500);
    const body = await response.json();
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'session-create-failed');
    assert.equal(body.available, true, '本路由的 available 形状保持原样');
    assert.equal(body.error.message, '答疑会话没能建起来，请稍后重试。');
    assert.equal(body.error.message.includes('C:\\secret'), false, '回执不许带本机路径 / OS 错误原文');
    assert.ok(warnings.some((args) => args.some((arg) => String(arg).includes('C:\\secret'))),
      '原始错误要原样进服务端日志，供本机排障');
  } finally {
    console.warn = originalWarn;
  }
});

test('#105/#107 注册入口：问答域的出口只挂建会话这一条路由（bin/dsh-plugin.ts 那一行调的就是它）', () => {
  const host = fakeHost();
  const { ctx, routes } = fakeCtx({ host });
  registerAskSessionRoute(ctx);
  const paths = routes.map((route) => route.path).sort();
  assert.deepEqual(paths, [QA_SESSION_PATH]);
  // 旧路由（#107 退役）一条都不许回来
  assert.equal(paths.includes('/api/studymate/ask'), false);
});
