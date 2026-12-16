/* ─────────────────────────────────────────────────────────────────────────
   StudyMate · 问答域 —— 「建一条答疑会话」的那条路由（#105）

   `POST /api/studymate/qa/session`：面板要一段真会话，而**客户端建不出来**——浏览器的
   `ISessions.create` 只序列化 `{workspaceId, cwd, sessionId}`，`agentPreset` 被**静默丢掉**
   （宿主请求类型与线上 schema 都收这个字段，只有客户端包装层丢）。所以会话只能由宿主半按
   「答疑模式」预设（`preset/qa/**`，id 是 `qa`）建，客户端只 `retain` 它并渲染它。

   一次请求做五件事，顺序照宿主的 `createWebhookSession`（`@deepseek-ai/dsh-webhook` 里唯一
   一份完整的程序化建会话范例）：

     1. 探模型：`probeModel` 说没有可用模型、或 `agentDefaultModel.currentSelection()` 给不出
        provider/model，就**不建会话**、如实返回 `{available:false, reason}`；
     2. `agentPresets.resolve('qa')` → `acquireScope(preset.id)`（把预设 revision 钉到创建窗口
        结束，用完就还——照 webhook 的 `using`/`__addDisposableResource`）；
     3. `agents.create({ sessionId, meta:{cwd, agentPreset:'qa'}, agentOptions, setup: mount })`
        ——`meta` 的字段名就是 `agentPreset`；`agentOptions` 是这条会话的 provider/model
        （见下面「模型只能自己带」那一段）；`setup` 里 `mount` 必须先跑（scope 后续注册都依赖它）；
     4. 标题写成「答疑 · 科目 · 节点」：走 `ctx.sessionTitle.rename(agent.session, title)`；
        这个服务**可能没挂**（宿主自己的报错文案是「renaming is unavailable: this deployment
        mounts no session-title service」）——缺了就如实降级（`renamed:false`），不抛、也不假装改过；
     5. 注入一条共享记忆：`agents.get(sessionId).inject(message)`，空就不注入。语义是「追加到
        next-step 桶、不唤醒 driver」，**可能错过已经领走本批的那次 pre-step**——已知竞态，接受
        （spec #102 Further Notes 第 4 条）。

   三处刻意的写法，别顺手改回去：

     · **不 dispose `AgentHandle`。** `agents.create` 返回的是 `{agent, dispose}`，而 `dispose()`
       会把刚建好的会话拆掉（webhook 也把它留给 ctx 生命周期）。健康的做法是「建完就撒手」：
       agent 归宿主 ctx 所有，会话由此活得比这次请求久。
     · **模型只能自己带。** 正常会话的 provider/model 是客户端选出来的（`dsh-api-session-controller`
       建会话时给 `agentOptions()`），而这条会话**不经过客户端**——少了它，agent 在第一次请求
       时抛 `agent "<id>" has no provider/model: set AgentOptions.provider and AgentOptions.model
       or supply both via the agent/request waterfall`，会话建起来了却答不出一句（实测踩过）。
       取法照 webhook 与那个 controller 的同一份：`ctx.agentDefaultModel.currentSelection()`。
     · **不 import 宿主的任何包**（`createUserMessage` 也不行）：本仓库的 Host 半是**零依赖**
       插件（`bin/dsh-plugin.ts` 的文件头写明）。共享记忆那条消息照 `createUserMessage` 的形状
       自己造（`{id, role:'user', content, source}`）——宿主那边它做的就是「补一个随机身份 +
       深冻」，运行期只认这几个字段（`@deepseek-ai/dsh-llm` 的 `createMessage`）。

   错误一律走 `lib/route-envelope.ts` 的**唯一信封**；`available:false` 是协商结果，与工具域
   的 `{available:false, reason}` 同一个形状。
   ───────────────────────────────────────────────────────────────────────── */

import { randomUUID } from 'node:crypto';

import { probeModel } from '../core/model.ts';
import { errorBody, routeError } from '../route-envelope.ts';
import { resolveWorkspace } from '../workspace.ts';
import { readMemoryFromWorkspace } from './memory.ts';

/** 与 `bin/dsh-plugin.ts` 那几条路由同一个命名空间（`/api/studymate/…`）。 */
export const QA_SESSION_PATH = '/api/studymate/qa/session';

/** 答疑模式预设的 id（`preset/qa/preset.yml` 那条；安装器写进 profile 的也是它）。 */
export const QA_AGENT_PRESET = 'qa';

/** 标题的固定前缀与分隔符：「答疑 · 科目 · 节点」。 */
export const ASK_SESSION_PREFIX = '答疑';
export const ASK_SESSION_SEP = ' · ';

/* ── 标题：拼法与识别（#105 的测试缝 1）───────────────────────────────────
   「标题即识别」是 spec #102 定死的机制：新建时写成这个前缀，「上一段会话」与侧边栏里
   一眼分得出都靠它，不再另存一份 id 清单。拼法与识别必须**只有一份**——宿主半拼出来的
   标题，客户端要用同一份判据去认。 */

/** 一段标题里的组成部分：去掉首尾空白、把内部换行折成空格（标题是单行文本）。 */
function titlePart(value: unknown): string {
  return (typeof value === 'string' ? value : '').trim().replace(/\s+/g, ' ');
}

/** 「答疑 · 科目 · 节点」；缺哪一节就少写哪一节，**不留空的分隔符**。 */
export function titleForAskSession(subject?: unknown, node?: unknown): string {
  return [ASK_SESSION_PREFIX, titlePart(subject), titlePart(node)].filter(Boolean).join(ASK_SESSION_SEP);
}

/**
 * 这条标题是不是我们建的答疑会话。
 *
 * 只认「答疑」+ 可选的一节或多节；**不是**「以答疑开头就算」——`答疑解惑` 这种别的标题、
 * 或者项目名恰好以「答疑」开头的 `displayTitle`（那是客户端的判据，用 `title` 避开）都不算。
 */
export function isAskSessionTitle(title?: unknown): boolean {
  if (typeof title !== 'string') return false;
  const text = title.trim();
  if (text === ASK_SESSION_PREFIX) return true;
  const head = ASK_SESSION_PREFIX + ASK_SESSION_SEP;
  return text.startsWith(head) && text.length > head.length;
}

/* ── 形状 ──────────────────────────────────────────────────────────────── */

/** 我们用到的预设注册表（宿主半零依赖，按**用到的成员**描述形状，全部可选）。 */
export interface AskPresetRegistry {
  resolve?: (id?: string) => Promise<{ id?: string } | undefined>;
  acquireScope?: (id?: string) => Promise<unknown>;
  mount?: (ctx: unknown, id?: string) => Promise<unknown>;
}

/** `agents.create` 的回执与 `agents.get` 的面：只用到这几个成员。 */
export interface AskAgentHandle {
  agent?: { session?: unknown; inject?: (message: unknown) => void } | undefined;
}

export interface AskAgents {
  create?: (options: unknown) => Promise<AskAgentHandle | undefined>;
  get?: (id: string) => { session?: unknown; inject?: (message: unknown) => void } | undefined;
}

/** 改名服务：`ctx.sessionTitle.rename(session, title)`（宿主半没有 `ISession.rename`）。 */
export interface AskSessionTitle {
  rename?: (session: unknown, title: string) => unknown;
}

/**
 * 部署默认模型：`ctx.agentDefaultModel.currentSelection()`（`dsh-agent-default-model` 的服务，
 * 名字就是 `agentDefaultModel`）。返回 `{provider, model, reasoningEffort?}`；没配默认模型时
 * 两个字段可能是空串——那种情况当成「取不到」，见 `agentOptionsOf`。
 */
export interface AskDefaultModel {
  currentSelection?: () => unknown;
}

/** 路由依赖。全部可注入：套件里换成假工作区、假预设表、假 agents，**不建真会话**。 */
export interface AskSessionDeps {
  /** 工作区目录（会话的 `meta.cwd`） */
  workspace: string;
  /** `ctx.agentPresets`（插件根 ctx 上的服务） */
  agentPresets?: AskPresetRegistry | null;
  /** `ctx.agents` */
  agents?: AskAgents | null;
  /** `ctx.sessionTitle`（可能没挂——缺了就如实降级） */
  sessionTitle?: AskSessionTitle | null;
  /** `ctx.agentDefaultModel`（会话的 provider/model 从这儿来；缺了就不建会话） */
  agentDefaultModel?: AskDefaultModel | null;
  /** `ctx.llm` 拿到的模型服务（可能没有） */
  llm?: unknown;
  /** 读共享记忆里**可注入的画像三节**（收窄在 `lib/ask/memory.ts`；默认实现就是它） */
  readMemory?: (workspace: string) => string;
  /** 现造会话 id（测试注入；不注入就是 `studymate-qa-<uuid>`） */
  createId?: () => string;
}

/** 回执。`available:false` = 确定没有可用模型；`ok:false` = 有模型但这次没建起来。 */
export interface AskSessionView {
  /** 模型能力探测的结论（与工具域同一个形状） */
  available: boolean;
  /** 这条会话建起来没有（`available:false` 时恒 false） */
  ok: boolean;
  /** 会话 id（客户端拿它 `retain`） */
  sessionId?: string;
  /** 标题该长什么样（「答疑 · 科目 · 节点」） */
  title?: string;
  /** 标题**真的写上了**没有：宿主可能没挂 sessionTitle 服务（那是如实降级，不是失败） */
  renamed?: boolean;
  /** 共享记忆真的注入了一条没有（空记忆不注入） */
  memoryInjected?: boolean;
  /** 失败时的可读原因与机器码（走唯一信封） */
  error?: { code: string; message: string };
  /** 不可用时的原因（与工具域同一份文案） */
  reason?: string;
}

/** 请求体：`{ subject, node }` 只用来拼标题（缺就少写一节）；`nodeId` / `lesson` 用来给 agent 一条课件指针。 */
export interface AskSessionInput {
  subject?: unknown;
  node?: unknown;
  /** 这一课的节点 id：取课件的工具只认它（`lib/tools/lesson-read.ts`）。缺就不注入指针。 */
  nodeId?: unknown;
  /** 课件文件（`<slug>/<文件名>.md`）：只写进指针里当路标，不进工具参数。 */
  lesson?: unknown;
}

/* ── 零件 ──────────────────────────────────────────────────────────────── */

/** 失败的那一格：走唯一信封（`lib/route-envelope.ts`），`available` 是同级字段。 */
function errorView(code: string, message: string): AskSessionView {
  return { available: true, ...errorBody(code, message) } as AskSessionView;
}

/** 没有可用模型：`available:false` 是协商结果（与工具域同一口径）。 */
function unavailableView(reason: string): AskSessionView {
  return { available: false, reason, ...errorBody('model-unavailable', reason) } as AskSessionView;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 从部署默认里取 `agents.create` 的 `agentOptions`（`{provider, model}`，可选 `reasoningEffort`）。
 * 取不到一个能用的组合就返回 `null`——**不**退化成「不带这个字段再试一次」：那样建出来的会话
 * 看着是好的，学生一按发送就抛 `has no provider/model`，比当场说「没模型」更坑。
 */
function agentOptionsOf(service?: AskDefaultModel | null): { provider: string; model: string; reasoningEffort?: string } | null {
  let selection: unknown;
  try {
    selection = service?.currentSelection?.();
  } catch {
    return null;
  }
  if (!selection || typeof selection !== 'object') return null;
  const record = selection as Record<string, unknown>;
  const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
  const provider = text(record.provider);
  const model = text(record.model);
  if (provider === '' || model === '') return null;
  const reasoningEffort = text(record.reasoningEffort);
  return { provider, model, ...(reasoningEffort === '' ? {} : { reasoningEffort }) };
}

/**
 * 造一条 UserMessage（`inject` 要的是完整消息，不是字符串）。
 *
 * 宿主那边 `createUserMessage({content, source})` 做的就是「补一个 `randomUUID` 身份 +
 * deepFreeze」；我们零依赖造不出那个函数，就照形状自己造。`source` 用 `{kind:'user'}`
 * （宿主自己的常客，最省事），不另造一个只有我们认识的 kind。
 */
function memoryMessage(text: string): unknown {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  };
}

/**
 * 节点 id 的安全形状：非空、不带空白与控制字符、不含 `/`、`\`、`..`，长度有上限。
 *
 * 这里只管「能不能安全地拼进一句话」——这个 id 到底存不存在、合不合课件 schema，是取课件那个
 * 工具的事（它拿不到就回一条「没有」）。不卡死成 `schemas/curriculum.schema.json` 那种
 * 小写点分式，是为了不把「id 还没按规范写」的工作区一并挡在门外。
 */
function usableNodeId(value: unknown): string {
  if (typeof value !== 'string') return '';
  const id = value.trim();
  if (id === '' || id.length > 64) return '';
  if (/[\s/\\\u0000-\u001f]/.test(id) || id.includes('..')) return '';
  return id;
}

/**
 * 这一课在哪、拿什么读：会话开张时注入一条，agent 就不用拿文件路径去猜工具参数（#163）。
 * 空串 = 没有可用的节点 id，调用方据此不注入。
 */
function lessonPointer(input: AskSessionInput): string {
  const id = usableNodeId(input.nodeId);
  if (id === '') return '';
  const lesson = typeof input.lesson === 'string' ? input.lesson.trim() : '';
  const where = lesson !== '' && lesson.length <= 200 && !/[\s\u0000-\u001f]/.test(lesson)
    ? `（这一课的课件：${lesson}）` : '';
  return `这一课的节点 id 是 ${id}${where}。要读正文或这一节点的题，就调 studymate_lesson_read 传这个 id——`
    + '它只认节点 id，带 / 或 .. 一律回报「没有」；别拿文件路径、科目名或标题去试。';
}

/** 还租来的预设 revision：`acquireScope` 的返回值是 `AsyncDisposable`（可能带 `dispose`）。 */
async function releaseScope(scope: unknown): Promise<void> {
  if (!scope || typeof scope !== 'object') return;
  const disposable = scope as { [Symbol.asyncDispose]?: () => Promise<unknown>; dispose?: () => Promise<unknown> };
  const asyncDispose = disposable[Symbol.asyncDispose];
  const dispose = disposable.dispose;
  try {
    if (typeof asyncDispose === 'function') await asyncDispose.call(disposable);
    else if (typeof dispose === 'function') await dispose.call(disposable);
  } catch {
    // 还不上就算了：租约由宿主回收，不该因为它把已经建好的会话结果吞掉
  }
}

/* ── 主流程 ────────────────────────────────────────────────────────────── */

/**
 * 建一条答疑会话。返回**普通对象**（不是 `Response`）：套件能把整份回执逐字段断言。
 *
 * 没有可用模型时**一条会话都不建**——不假装会答（面板那边显示 reason）。
 */
export async function openAskSession(deps: AskSessionDeps, input: AskSessionInput = {}): Promise<AskSessionView> {
  const title = titleForAskSession(input.subject, input.node);

  // 1. 能力探测（与工具域同一份判据，见 lib/core/model.ts）
  const capability = probeModel({ get: (name: string) => (name === 'llm' ? deps.llm : undefined) });
  if (!capability.available) return unavailableView(capability.reason ?? '模型能力不可用');

  // 1′ 会话的 provider/model（见文件头「模型只能自己带」）：这一步与上面那条探测是两回事——
  //    上面问「这条链路上有没有模型」，这里问「这条会话用哪一个」。少一个都不建。
  const agentOptions = agentOptionsOf(deps.agentDefaultModel);
  if (!agentOptions) {
    return unavailableView('宿主没给出可用的默认模型（ctx.agentDefaultModel.currentSelection() 里没有 '
      + 'provider/model）——先在模型设置里选一个默认模型，再开答疑会话');
  }

  // 2. 预设：没有注册表 / 没有「答疑模式」就建不出来（这不是「没有模型」，是配置缺了）
  const presets = deps.agentPresets;
  if (!presets || typeof presets.resolve !== 'function' || typeof presets.mount !== 'function') {
    return errorView('preset-unavailable',
      '这个宿主没把预设注册表交给插件（ctx.agentPresets 不在）：答疑会话按「答疑模式」预设跑，没有它就建不出来');
  }
  let presetId = QA_AGENT_PRESET;
  try {
    const preset = await presets.resolve(QA_AGENT_PRESET);
    if (preset && typeof preset.id === 'string' && preset.id.trim()) presetId = preset.id.trim();
  } catch (error) {
    return errorView('preset-unavailable',
      `读不到「答疑模式」预设（${QA_AGENT_PRESET}）：${messageOf(error)}。先跑一次 npx @yunmiao/studymate install，再重启 DSH`);
  }

  const agents = deps.agents;
  if (!agents || typeof agents.create !== 'function') {
    return errorView('session-create-failed',
      '这个宿主没把会话服务交给插件（ctx.agents 不在）：建不出答疑会话');
  }
  // 绑一下：上面的检查把 mount 收窄了，而它要穿过 await 在 setup 闭包里被调
  const mountPreset = presets.mount.bind(presets);

  let scope: unknown = null;
  try {
    if (typeof presets.acquireScope === 'function') scope = await presets.acquireScope(presetId);
  } catch {
    // 租不到 revision 不是致命：创建窗口里预设照样解析得动（webhook 也只是「冷读」用）
    scope = null;
  }

  const sessionId = deps.createId ? deps.createId() : `studymate-qa-${randomUUID()}`;
  let handle: AskAgentHandle | undefined;
  try {
    handle = await agents.create({
      sessionId,
      // meta.agentPreset 是 durable session metadata（落盘）：侧边栏/设置页据此认这条会话按哪条预设跑
      meta: { cwd: deps.workspace, agentPreset: presetId },
      // 这条会话的 provider/model：不给它，agent 第一次请求就抛「has no provider/model」
      agentOptions,
      // setup 里 mount 必须**先于**别的 scoped 注册（restrict 的合法名字集依赖已挂上的层，见 #104）
      setup: async (agentCtx: unknown) => { await mountPreset(agentCtx, presetId); },
    });
  } catch (error) {
    return errorView('session-create-failed', `建答疑会话失败：${messageOf(error)}`);
  } finally {
    // 预设 revision 用完就还。**注意这里没有 `handle.dispose()`**——那是拆掉刚建好的会话；
    // handle 归宿主 ctx 的生命周期管（文件头「两处刻意的写法」）。
    await releaseScope(scope);
  }

  const live = handle?.agent ?? agents.get?.(sessionId);

  // 4. 标题：宿主的 sessionTitle 服务可能没挂 → 如实降级（没有标题就没有前缀识别，但会话是好的）
  const titleService = deps.sessionTitle;
  let renamed = false;
  const session = live?.session;
  if (session && titleService && typeof titleService.rename === 'function') {
    try {
      titleService.rename(session, title);
      renamed = true;
    } catch {
      renamed = false;
    }
  }

  // 5. 共享记忆：会话开张注入一条，之后不再重复（这条路由一条会话只跑一次）。空就不注入。
  //    `readMemoryFromWorkspace` 交出来的已经是**画像三节**（#190）——`积累` 与整份科目记忆
  //    到不了这儿；空骨架也是一个字的画像内容都没有，同样不注入。
  const memory = (deps.readMemory ?? readMemoryFromWorkspace)(deps.workspace).trim();
  let memoryInjected = false;
  if (memory !== '' && live && typeof live.inject === 'function') {
    live.inject(memoryMessage(memory));
    memoryInjected = true;
  }

  // 5′ 课件指针：把这一课的节点 id 明写进上下文，agent 才谈得上按需读正文（#163）。
  //    和记忆一样是「开张一条」，没给可用的 id 就不注入——不拿半句话占位。
  const pointer = lessonPointer(input);
  if (pointer !== '' && live && typeof live.inject === 'function') {
    live.inject(memoryMessage(pointer));
  }

  return { available: true, ok: true, sessionId, title, renamed, memoryInjected };
}

/* ── 路由注册 ──────────────────────────────────────────────────────────── */

/** `ctx.inject(['connection'], …)` 给的那层上下文：与 `/api/studymate/*` 下其余路由同一形状。 */
export interface AskSessionRouteContext {
  agentPresets?: unknown;
  connection?: { fetch?: { register?: (route: unknown) => unknown } };
  effect?: (fn: () => unknown, description?: string) => unknown;
  get?: (name: string) => unknown;
  inject?: (names: string[], handler: (ctx: unknown) => void) => unknown;
}

/**
 * 把「建答疑会话」挂到插件上。注册约定与其余路由逐字相同：`connection` 就绪才注册，缺了就不挂。
 * 它是问答域**唯一**的注册入口（`bin/dsh-plugin.ts` 那一行调的就是它）——#107 之后这个域里
 * 没有第二条路由了。
 */
export function registerAskSessionRoute(ctx: AskSessionRouteContext): void {
  if (typeof ctx.inject !== 'function') return;
  // agentPresets 在插件根 ctx 上（`bin/dsh-plugin.ts` 的 `export const inject = ['agentPresets']`）；
  // 闭包进来，别指望 connection 那层也反射得到。
  const rootPresets = ctx.agentPresets ?? ctx.get?.('agentPresets');
  ctx.inject(['connection'], (connectionCtx: unknown) => {
    const child = connectionCtx as {
      connection?: { fetch?: { register?: (route: unknown) => unknown } };
      effect?: (fn: () => unknown, description?: string) => unknown;
      get?: (name: string) => unknown;
    };
    const connection = child?.connection;
    if (!connection?.fetch?.register || typeof child.effect !== 'function') return;
    child.effect(() => connection.fetch!.register!({
      path: QA_SESSION_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request: Request): Promise<Response> => {
        const body = await request.json().catch(() => null);
        if (!body || typeof body !== 'object') {
          return routeError(400, 'body-invalid', '请求体要是 JSON 对象：{ subject, node } 拼标题，{ nodeId, lesson } 给课件指针（都可缺）', { available: true });
        }
        const workspace = resolveWorkspace();
        if (!workspace) {
          return routeError(500, 'workspace-missing', '没找到学习工作区：~/.dsh/studymate-config.yaml 里没有 workspace。先跑一次 npx @yunmiao/studymate install。', { available: true });
        }
        try {
          const view = await openAskSession({
            workspace,
            agentPresets: (rootPresets ?? child.get?.('agentPresets')) as AskPresetRegistry | undefined,
            agents: child.get?.('agents') as AskAgents | undefined,
            // 可能没挂：拿不到就是如实降级（见 openAskSession 第 4 步）
            sessionTitle: child.get?.('sessionTitle') as AskSessionTitle | undefined,
            // 会话的 provider/model 从这儿来（`dsh-agent-default-model` 的服务名就是它）
            agentDefaultModel: child.get?.('agentDefaultModel') as AskDefaultModel | undefined,
            llm: child.get?.('llm'),
          }, body as AskSessionInput);
          // 面板按状态码区分「没模型」与「建不出来」
          const status = view.ok ? 200
            : view.available === false ? 503
              : 500;
          return Response.json(view, { status });
        } catch (error) {
          // 未预期异常：原始诊断只进服务端日志（本机排障），回执给学生一句固定文案；
          // 码与 `available: true` 保持本路由原有形状，不与内部 `errorView` 那层混。
          console.warn('StudyMate：建答疑会话路由发生未预期错误。', error);
          return routeError(500, 'session-create-failed', '答疑会话没能建起来，请稍后重试。', { available: true });
        }
      },
    }), 'studymate: 建答疑会话路由');
  });
}
