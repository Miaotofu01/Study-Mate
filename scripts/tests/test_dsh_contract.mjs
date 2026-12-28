/* ─────────────────────────────────────────────────────────────────────────
   StudyMate · 宿主契约守门（按需套件，`npm run test:dsh-contract`）

   为什么单独有这一份：仓库里那条**默认门禁**里的 schema 检查
   （`scripts/tests/test_tools_schema_subset.mjs`）把宿主的规则**手抄**成了一张关键字清单。
   手抄就会漂——2026-10-07 真出过一次：`studymate_lesson_read` 的输出契约写成
   `found: { const: true }`（有 `const` 没 `type`），宿主 `assertSupportedJsonSchema`
   当场拒收，那条预设行整行挂不上，答疑会话**建都建不起来**；而当时那道手抄的检查
   **绿着通过**——它抄漏了「放置规则」（`const` 必须配 `type` 或 `oneOf`）。

   这里的做法换一层：**不抄规则，直接拿宿主自己的校验器**扫我们注册点上每一个工具。
   它要一份真宿主安装（`STUDYMATE_DSH_PACKAGE`，与 `test:dsh` 同一个环境变量），所以
   不进默认门禁、也不进 CI（CI 没有宿主包）。没设这个变量时整份跳过。

   五件事，缺一不可：

     1. **扫**：`registerStudyMate` 的十五个原生工具 + 答疑预设那条插件行注册的只读工具，
        逐个把 `parameters` 与 `output.schema` 交给宿主的 `assertSupportedJsonSchema`；
     2. **反证**：同一个校验器对一份已知不合规的 schema 必须**报错**——否则这条套件自己
        就是个空转（第 1 条绿了也说明不了任何事）；
     3. **对照参考实现**：程序化建会话的字段清单（`agents.create` 的 `sessionId / meta /
        agentOptions / setup`）住在宿主的 `createWebhookSession` 里。这里读那份源码，断言
        它**仍然**这么写——宿主改了契约，这里先红，然后再去改我们的调用。同一份字段清单在
        `test_host_ask_session.mjs`（默认门禁）里按「我们递出去的键」钉了一遍。
     4. **预设行的模块解析**：宿主删掉一个子路径导出（0.2.2 的
        `dsh-tool-subagent-control/list-agents`，见 #244），硬挂着的行会让**整条预设**
        被判 broken。这里用宿主安装根上的 `createRequire().resolve` 逐行解析；解析不到的
        必须带停用条件、并且按宿主的方式求值为 true。
     5. **客户端会话正文**：#380 的两个必填形状——`sessions.retain` 的
        `facets: { conversation: true }`（DSH ≥ 0.2.3 按 facet 组装正文）与
        `conversation.content` 的 `onWorkspaceSelected`（DSH 0.3 起必填）。这里读宿主的
        contract 声明，断言它**仍然**要这两项；再读我们 `lib/client.js` 的调用块与官方参考
        实现 `dsh-client-ui-subagent`，两边逐个字段对上。少一项，面板正文就静默为空。
   ───────────────────────────────────────────────────────────────────────── */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

import { parseYaml } from '../../lib/yaml.ts';
import { fakeContext, loadTools } from './fixtures/tools.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** 与 `test:dsh`（`test_dsh_runtime.mjs`）同一个环境变量：已安装的 DSH 包目录（只读）。 */
const runtime = process.env.STUDYMATE_DSH_PACKAGE;

/** 参考实现里那次 `agents.create` 的字段（`createWebhookSession`）。我们的调用必须逐项带上。 */
export const REFERENCE_CREATE_KEYS = ['sessionId', 'meta', 'agentOptions', 'setup'];

/**
 * 在已安装的宿主包里找一个模块。
 *
 * npm 与 pnpm 两种铺法都试：`<pkg>/node_modules/@deepseek-ai/<x>` 与
 * `<pkg>/../<x>`（后者是 `STUDYMATE_DSH_PACKAGE` 直接指到 `@deepseek-ai` 那一层时）。
 * 找不到返回 null——调用方据此**跳过并说明**，不把它当成失败（旧宿主可能没有这个模块）。
 */
function hostModule(pkg, relative) {
  for (const candidate of [
    path.join(pkg, 'node_modules', '@deepseek-ai', relative),
    path.join(pkg, '..', relative),
  ]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/** 截出源码里某个调用（括号配平）的文本，用来断言这次调用带了哪些入参。
 *
 *  `needle` 要挑**只出现在真调用上**的那一段：`sessions.retain(` 也会出现在注释里，
 *  所以 #380 那两条用的是 `reference = sessions.retain(`。
 */
function callBlock(source, needle) {
  const at = source.indexOf(needle);
  assert.notEqual(at, -1, `源码里找不到调用：${needle}`);
  const open = source.indexOf('(', at);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '(') depth += 1;
    else if (source[index] === ')') {
      depth -= 1;
      if (depth === 0) return source.slice(open, index + 1);
    }
  }
  return assert.fail(`源码里的调用括号没配平：${needle}`);
}

/** 没给真宿主就**明确跳过**——不许空跑成 pass。

    `t.skip` 之前这里写的是裸 `return;`：`node:test` 把「回调正常跑完」记成通过，于是没设
    `STUDYMATE_DSH_PACKAGE` 时四条里有一条显示跳过、另外三条显示通过，而那三条一条断言都没做。
    「这一条到底验过没有」因此不可知——`test_dsh_plugin_cli.mjs` 就是同一类问题在载入阶段
    静默死了几周的。判据与措辞一处定义，别处只给指针。 */
function requireRuntime(t) {
  if (runtime === undefined || runtime === '') {
    t.skip('未设置 STUDYMATE_DSH_PACKAGE：跳过真宿主契约检查（见 scripts/tests/README.md）');
    return false;
  }
  return true;
}

test('宿主契约：没给 STUDYMATE_DSH_PACKAGE 就跳过（与 test:dsh 同一口径）', t => {
  if (!requireRuntime(t)) return;
  assert.ok(fs.existsSync(runtime), `STUDYMATE_DSH_PACKAGE 指向的目录不存在：${runtime}`);
});

/** 注册点上全部工具的定义：十五个原生工具 + 答疑预设那条行注册的只读工具。 */
async function allDefinitions() {
  const { registerStudyMate } = await loadTools();
  const learning = fakeContext();
  registerStudyMate(learning.ctx);

  const preset = await import('../../lib/tools/qa-preset.ts');
  const qa = fakeContext();
  // 预设作用域里那条 restriction 在这份套件里没有受众：`deny` 的名单校验会走真宿主逻辑，
  // 这里只要它别挡住工具注册。
  qa.ctx.tools.restrict = () => () => {};
  preset.apply(qa.ctx);

  return [
    ...[...learning.definitions.values()].map(definition => ({ where: '学习面', definition })),
    ...[...qa.definitions.values()].map(definition => ({ where: '答疑面', definition })),
  ];
}

test('宿主契约：注册点上每个工具的 schema 都过宿主自己的校验器', async t => {
  if (!requireRuntime(t)) return;

  // 0.2 把校验器放在 lib/types/json-schema.js；0.3 收进 lib/index.js 的导出里。
  const modulePath = hostModule(runtime, path.join('dsh-tools', 'lib', 'types', 'json-schema.js'))
    ?? hostModule(runtime, path.join('dsh-tools', 'lib', 'index.js'));
  if (modulePath === null) {
    t.skip(`这份宿主安装里找不到 dsh-tools 的 json-schema 模块（${runtime}）：跳过`);
    return;
  }
  const { assertSupportedJsonSchema } = await import(pathToFileURL(modulePath).href);
  assert.equal(typeof assertSupportedJsonSchema, 'function', '宿主校验器没导出 assertSupportedJsonSchema，套件要跟着改');

  const definitions = await allDefinitions();
  assert.ok(definitions.length >= 15, `注册点上应该至少有 15 个工具，实际 ${definitions.length} 个`);

  const problems = [];
  for (const { where, definition } of definitions) {
    for (const [what, schema] of [
      ['parameters', definition.parameters],
      ['output.schema', definition.output?.schema],
    ]) {
      if (schema === undefined) continue;
      try {
        assertSupportedJsonSchema(schema);
      } catch (error) {
        problems.push(`${where} · ${definition.name} · ${what}\n    ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  assert.deepEqual(problems, [], `宿主不认这些 schema：\n${problems.join('\n')}`);
});

test('宿主契约：反证——宿主校验器对已知不合规的 schema 必须报错', async t => {
  if (!requireRuntime(t)) return;

  const modulePath = hostModule(runtime, path.join('dsh-tools', 'lib', 'types', 'json-schema.js'))
    ?? hostModule(runtime, path.join('dsh-tools', 'lib', 'index.js'));
  if (modulePath === null) {
    t.skip('这份宿主安装里找不到 dsh-tools 的 json-schema 模块：跳过');
    return;
  }
  const { assertSupportedJsonSchema } = await import(pathToFileURL(modulePath).href);

  // 就是 2026-10-07 那次事故的原形状：有 `const` 没 `type`。
  const knownBad = {
    type: 'object',
    additionalProperties: false,
    required: ['found'],
    properties: { found: { const: true } },
  };
  assert.throws(() => assertSupportedJsonSchema(knownBad),
    /requires type or oneOf/, '这条校验器认了这个 schema：那第 2 条扫出来的绿不算数');

  // 同一个校验器对合规形状必须放行（否则它只会拒绝一切，反证也说明不了什么）
  assertSupportedJsonSchema({
    type: 'object',
    additionalProperties: false,
    required: ['found'],
    properties: { found: { type: 'boolean', const: true } },
  });
});

/** 截出某个 `export interface Name { ... }` 的完整块（含嵌套花括号）；找不到返回 null。 */
function interfaceBlock(source, name) {
  const match = new RegExp(`(?:export\\s+)?interface\\s+${name}\\b`).exec(source);
  if (match === null) return null;
  const start = source.indexOf('{', match.index);
  let depth = 0;
  for (let index = start; index < source.length; index++) {
    if (source[index] === '{') depth++;
    else if (source[index] === '}' && --depth === 0) return source.slice(start, index + 1);
  }
  return null;
}

/**
 * 某个接口连同它 `extends` 的父接口声明。
 *
 * DSH 0.4 把 `agentOptions` / `setup` 从 `CreateAgentOptions` 挪进了父接口 `AgentStartOptions`；
 * 只看一个接口自己的花括号会误报字段消失。
 */
function interfaceSource(source, name, seen = new Set()) {
  if (seen.has(name)) return null;
  seen.add(name);
  const header = new RegExp(`(?:export\\s+)?interface\\s+${name}\\b([^{]*)\\{`).exec(source);
  const block = interfaceBlock(source, name);
  if (header === null || block === null) return null;
  const clause = /\bextends\s+(.+)$/.exec(header[1].trim());
  const parents = clause === null ? [] : clause[1].split(',')
    .map(part => part.trim().replace(/<.*$/, '').split('.').pop())
    .filter(Boolean);
  return [block, ...parents.map(parent => interfaceSource(source, parent, seen)).filter(Boolean)].join('\n');
}

test('宿主契约：参考实现的 createWebhookSession 或类型声明仍然接受那四个字段', async t => {
  if (!requireRuntime(t)) return;

  // DSH 0.3 的 npm 包不再随附实验性的 `dsh-webhook`；退回宿主自己的类型声明，
  // `CreateAgentOptions` 连同继承的父接口要能给出这四个字段（字段类型的出处见工程约束 §三）。
  const webhook = hostModule(runtime, path.join('dsh-webhook', 'lib', 'types', 'session.js'));
  const types = hostModule(runtime, path.join('dsh-agent', 'lib', 'types', 'index.d.ts'));
  const declared = types === null
    ? null
    : interfaceSource(fs.readFileSync(types, 'utf8'), 'CreateAgentOptions');
  const source = webhook !== null ? fs.readFileSync(webhook, 'utf8') : declared;
  if (source === null) {
    t.skip(`这份宿主安装里找不到 dsh-webhook 的 session.js，也找不到 dsh-agent 的 CreateAgentOptions 声明（${runtime}）：跳过`);
    return;
  }

  // 只认「那次调用块/声明里出现过这几个键」。宿主改了契约（改名、删字段），这里先红，
  // 然后再去改 lib/ask/session.ts 的调用并重跑 test_host_ask_session.mjs。
  const missing = REFERENCE_CREATE_KEYS.filter(key => !source.includes(key));
  assert.deepEqual(missing, [],
    `宿主参考调用/类型声明里不再出现这些字段：${missing.join('、')}——`
    + '先读那份源码确认新契约，再改 lib/ask/session.ts 与 test_host_ask_session.mjs');
  assert.ok(source.includes('meta') && source.includes('agentPreset'),
    '参考调用里 meta.agentPreset 不见了：按预设建会话的契约可能已经换了写法');
});

/* ── 四条：预设里每一行的模块都得解析得到 ────────────────────────────────────

   2026-11-06（#244）：DSH 0.2.2-rc.1 把 `list_agents` 并进主包，删掉了
   `@deepseek-ai/dsh-tool-subagent-control/list-agents` 这个子路径导出；预设里那一行
   还硬挂着，加载器解析不到，宿主就把「有一行起不来」判成**整条预设 broken**——
   「学习模式」在预设列表里显示加载失败，老会话也跟着恢复不了。

   判据就是加载器那一套：宿主安装根上 `createRequire(...).resolve(名字)`。
   解析不到的行走两步：必须带 `disabled` 表达式（没有＝整条预设会被判 broken），
   并且用宿主自己的求值方式（`with (ctx) { return eval(expr) }`，`baseUrl` 指宿主安装根）
   求一遍必须是 true。这样既抓「宿主删了东西」，也抓「条件写反了、永远不停用」。

   自己的两条子路径（`@yunmiao/studymate/*`）跳过：它们由安装器写进 profile，宿主安装根上
   本来就没有，不是宿主契约的一部分。 */
const PRESET_SOURCES = [
  ['学习模式', path.join('preset', 'learning', 'agent.cordis.yml')],
  ['答疑模式', path.join('preset', 'qa', 'agent.cordis.yml')],
];

/** 预设是「行 + 分组」的两层结构；分组行（`cordis:group`）只展开孩子，自己不挂模块。 */
function presetRows(rows, found = []) {
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row === null || typeof row !== 'object') continue;
    if (row.group === true) presetRows(row.config, found);
    else if (typeof row.name === 'string') found.push(row);
  }
  return found;
}

test('宿主契约：预设里每一行的模块都解析得到，解析不到的必须自带停用条件', async t => {
  if (!requireRuntime(t)) return;

  const anchor = path.join(runtime, 'package.json');
  const hostRequire = createRequire(anchor);
  const resolvable = (name) => {
    try { hostRequire.resolve(name); return true; } catch { return false; }
  };
  // 与 cordis 的 `!!js` 求值同一条路：`with (ctx) { return eval(expr) }`。
  const evaluate = (expression) => {
    const run = new Function('ctx', `with (ctx) { return eval(${JSON.stringify(expression)}); }`);
    return run({ baseUrl: anchor });
  };

  const problems = [];
  for (const [label, relative] of PRESET_SOURCES) {
    const file = path.join(ROOT, relative);
    const rows = presetRows(parseYaml(fs.readFileSync(file, 'utf8'), {
      file, tags: 'expression', blockScalars: true, plainScalarContinuation: true,
    }));
    assert.ok(rows.length > 0, `${label}的预设一行都没读出来：${relative}`);
    for (const row of rows) {
      if (row.name.startsWith('cordis:') || row.name.startsWith('@yunmiao/studymate')) continue;
      if (resolvable(row.name)) continue;
      const expression = row.disabled !== null && typeof row.disabled === 'object' && '__jsExpr' in row.disabled
        ? row.disabled.__jsExpr
        : undefined;
      if (expression === undefined) {
        problems.push(`${label} ${row.id}: ${row.name} 在这个宿主上解析不到，又没带停用条件——`
          + '整条预设会被判 broken（见 #244）');
        continue;
      }
      let disabled;
      try { disabled = evaluate(expression); } catch (error) {
        problems.push(`${label} ${row.id}: 停用条件求值失败——${error.message}`);
        continue;
      }
      if (disabled !== true) {
        problems.push(`${label} ${row.id}: ${row.name} 解析不到，停用条件却给了 ${String(disabled)}——`
          + '条件写反了或者判据不对');
      }
    }
  }
  assert.deepEqual(problems, []);
});

/* ══ 五、客户端会话正文（#380） ═══════════════════════════════════════════ */

/* 这两条守的是「我们送出去的客户端形状」：宿主**没有**这两项时跳过（0.2.x 忽略多余的入参，
   不是失败）；宿主有了、我们没跟——那才是要红的漂移。判据读的是宿主自己的 contract 声明，
   不是手抄的字段清单。 */
test('宿主契约（#380）：宿主声明要 conversation facet / onWorkspaceSelected 时，我们的调用必须带上', t => {
  if (!requireRuntime(t)) return;
  const sessionsDts = hostModule(runtime, path.join(
    'dsh-api-session-controller', 'lib', 'types', 'client', 'contract', 'sessions.d.ts'));
  const slotsDts = hostModule(runtime, path.join(
    'dsh-client-ui-conversation', 'lib', 'types', 'client', 'contract', 'slots.d.ts'));
  if (!sessionsDts || !slotsDts) {
    t.skip('这份宿主没有客户端 contract 声明（旧版布局）：跳过 #380 形状检查');
    return;
  }
  const hostSessions = fs.readFileSync(sessionsDts, 'utf8');
  const hostSlots = fs.readFileSync(slotsDts, 'utf8');
  const wantsFacets = hostSessions.includes('SessionRetainOptions')
    && /facets\s*\??\s*:/.test(hostSessions);
  const wantsWorkspaceSelected = hostSlots.includes('ConversationContentInputProps')
    && hostSlots.includes('onWorkspaceSelected');
  if (!wantsFacets && !wantsWorkspaceSelected) {
    t.skip('这份宿主（0.2.x）还没有 #380 的契约：跳过（旧宿主会忽略多带的入参）');
    return;
  }

  // 两个会自己 retain 会话、再拿 SessionProvider 渲染宿主正文的入口都要守：
  // 案例阅读端（lib/client.js）与无界笔记的宿主桥（client/notes/host/bridge.jsx）。
  const panels = [
    {
      label: '答疑面板（lib/client.js）',
      source: fs.readFileSync(path.join(ROOT, 'lib', 'client.js'), 'utf8'),
      retain: 'reference = sessions.retain(',
      inject: /inject:\s*\[[^\]]*['"]uiWorkspace['"]/,
    },
    {
      label: '笔记桥（client/notes/host/bridge.jsx）',
      source: fs.readFileSync(path.join(ROOT, 'client', 'notes', 'host', 'bridge.jsx'), 'utf8'),
      retain: 'hostKit.sessions.retain(selectedId,',
      inject: /inputTriggers\s*=\s*\[[^\]]*['"]uiWorkspace['"]/,
    },
  ];
  for (const panel of panels) {
    if (wantsFacets) {
      const retain = callBlock(panel.source, panel.retain);
      assert.match(retain, /facets\s*:\s*\{\s*conversation\s*:\s*true\s*\}/,
        `${panel.label}：宿主的 SessionRetainOptions 仍要 facets，我们 retain 却没请求 conversation facet：正文会是空的（#380）`);
    }
    if (wantsWorkspaceSelected) {
      const embed = callBlock(panel.source, "renderFactorySlot('conversation.content'");
      assert.match(embed, /onWorkspaceSelected\s*:/,
        `${panel.label}：宿主的 ConversationContentInputProps 仍要 onWorkspaceSelected，我们没给（#380）`);
      assert.match(panel.source, panel.inject,
        `${panel.label}：没把 uiWorkspace 放进插件 inject：onWorkspaceSelected 没有落点（#380）`);
    }
  }
  if (wantsWorkspaceSelected) {
    // 服务要真的被加载：package.json 的 dsh.client.inject 是宿主装客户端插件时的包清单。
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const packages = (manifest.dsh && manifest.dsh.client && manifest.dsh.client.inject) || [];
    assert.ok(packages.includes('@deepseek-ai/dsh-client-ui-workspace'),
      'package.json 的 dsh.client.inject 少了 dsh-client-ui-workspace：宿主可能不加载 uiWorkspace 服务（#380）');
  }
});

test('宿主契约（#380）：官方参考实现（ui-subagent）的会话正文形状与我们的一致', t => {
  if (!requireRuntime(t)) return;
  const reference = hostModule(runtime, path.join('dsh-client-ui-subagent', 'lib', 'client.js'));
  if (!reference) {
    t.skip('这份宿主没有 dsh-client-ui-subagent/lib/client.js：跳过参考实现对照');
    return;
  }
  const source = fs.readFileSync(reference, 'utf8');
  const officialFacets = /facets\s*:\s*\{\s*conversation\s*:\s*true\s*\}/.test(source);
  const officialWorkspace = /onWorkspaceSelected\s*:/.test(source);
  if (!officialFacets && !officialWorkspace) {
    t.skip('这份宿主的参考实现还没有 #380 的形状（0.2.x）：跳过');
    return;
  }
  const panels = [
    { label: '答疑面板', source: fs.readFileSync(path.join(ROOT, 'lib', 'client.js'), 'utf8'), retain: 'reference = sessions.retain(' },
    { label: '笔记桥', source: fs.readFileSync(path.join(ROOT, 'client', 'notes', 'host', 'bridge.jsx'), 'utf8'), retain: 'hostKit.sessions.retain(selectedId,' },
  ];
  for (const panel of panels) {
    if (officialFacets) {
      assert.match(callBlock(panel.source, panel.retain),
        /facets\s*:\s*\{\s*conversation\s*:\s*true\s*\}/,
        `官方副栏 retain 带了 conversation facet，我们的${panel.label}没带（#380）`);
    }
    if (officialWorkspace) {
      assert.match(callBlock(panel.source, "renderFactorySlot('conversation.content'"),
        /onWorkspaceSelected\s*:/,
        `官方副栏把 onWorkspaceSelected 转给 uiWorkspace，我们的${panel.label}没给（#380）`);
    }
  }
});
