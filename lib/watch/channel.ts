/* ─────────────────────────────────────────────────────────────────────────
   StudyMate · 变更推送通道（#74）—— 一条 SSE 流

   **推的是变更通知，不是整份数据**：`lib/watch/notice.ts` 里那个
   `{kind:'changed', domains, at, seq}`，页面收到后自己按需重取。

   两条路，优先用不占 `/api` 更新准入队列的 webServer 精确路由：

   路 A（兼容退路）`connection.fetch.register({path:'/api/studymate/events', …})`
     返回一个 **body 没写完的 `Response`**。为什么这样能当 SSE 用：载体的
     `bridge()` 是「先 writeHead，再 `for await (chunk of response.body)` 逐个 write」
     （dsh-client-connection/lib/index.js:34-100），所以只要我们不 close 这个
     ReadableStream，字节就是一条条推出去的。附带好处：路由挂在 `/api` 下，
     **Host/Origin 围栏与浏览器会话认证由载体自动做**（§6.3），我们一行认证都不用写。

   路 B（默认）`ctx.webServer.register({kind:'exact', path:'/plugins/studymate/events'})`
     裸 node `IncomingMessage`/`ServerResponse`（§6.5 的官方 HMR 模板，逐条照抄）。
     这条路**不在** `/api` 围栏里，认证自己判（按宿主能力分三档）：
     · 0.3 宿主（`connection.admit` 在、`requestRejection` 不在）：注册时声明 `auth: 'required'`，
       由宿主按 Peer 判，处理器不再重复判（也**不**套本机来源判据——宿主认证通过的非回环访问
       不该被误拒 403）；
     · 旧宿主（`connection.requestRejection` 在）：调 `connection.requestRejection(req)`，拒码原样透出；
     · 两者都没有（`connection` 缺失等）：裸路由只放行本机来源（`localSourceRejection`），
       其余 403 且不建流，并且每次建连都会 `console.warn` 一句（不许静默地开一个谁都能读的端点）。

   没有心跳定时器：loopback 上没有中间代理会掐闲置连接，而写定时器要自己管生命周期
   （拔线、卸载、HMR 重载叠份）。断线由客户端的 EventSource 自己重连，
   重连成功后 `onopen` 会触发一次静默重取对账（见 lib/client.js）。
   ───────────────────────────────────────────────────────────────────────── */

import type { IncomingMessage, ServerResponse } from 'node:http';

import { sseFrame, sseGreeting, subscribeNotices } from './notice.ts';

/** 路由挂在 `/api` 之下：载体自动做围栏 + 浏览器会话认证。 */
export const EVENTS_PATH = '/api/studymate/events';
/** 默认路径：`/plugins/*` 不属于 `/api` 围栏，认证自己判。 */
export const FALLBACK_EVENTS_PATH = '/plugins/studymate/events';

/** 一个已经连上的页面。两条路都在这里收口，广播逻辑只有一份。 */
export interface SseClient {
  send(text: string): void;
  close(): void;
}

export interface PushChannel {
  /** 已连上的页面数（测试与探针用）。 */
  size(): number;
  add(client: SseClient): void;
  remove(client: SseClient): void;
  disconnectAll(): void;
  closeAll(): void;
}

/** 建一条通道：订阅通知总线，来一条广播一条。返回的那份要负责 `closeAll()`。 */
export function createChannel(): PushChannel {
  const clients = new Set<SseClient>();
  const unsubscribe = subscribeNotices((notice) => {
    const frame = sseFrame(notice);
    for (const client of [...clients]) {
      try { client.send(frame); } catch { clients.delete(client); }
    }
  });
  const disconnectAll = (): void => {
    for (const client of clients) {
      clients.delete(client);
      try { client.close(); } catch { /* 关不掉就算了 */ }
    }
  };
  return {
    size: () => clients.size,
    add(client) { clients.add(client); },
    remove(client) { clients.delete(client); },
    disconnectAll,
    closeAll() {
      unsubscribe();
      disconnectAll();
    },
  };
}

/* ── 路 A：流式 Response（`/api/studymate/events`）──────────────────────── */

/**
 * 一个永远不主动 `close()` 的 `Response`：body 是 ReadableStream，
 * 之后每来一条通知就 enqueue 一帧。
 */
export function streamResponse(channel: PushChannel, request: Request): Response {
  const encoder = new TextEncoder();
  let client: SseClient | null = null;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let open = true;
      const entry: SseClient = {
        send(text) {
          if (!open) return;
          try { controller.enqueue(encoder.encode(text)); } catch { open = false; }
        },
        close() {
          if (!open) return;
          open = false;
          try { controller.close(); } catch { /* 已经关了 */ }
        },
      };
      client = entry;
      channel.add(entry);
      // 问候是一行注释（`:` 开头），EventSource 不派发它；它让「通道真的通了」可观测
      // （探针按 backend= 断言到底用的是哪条监听后端）。
      entry.send(sseGreeting());

      // 载体在 `res` 关闭时 abort 这个 signal（bridge 里 res.on('close')）：
      // 页面关掉/刷新时这里必须把客户端摘掉，否则连接集合只涨不减。
      const drop = (): void => {
        channel.remove(entry);
        // 载体的 bridge() 仍在 `for await (response.body)` 等流结束。只从集合摘掉
        // 不会结束 ReadableStream，会把 `/api` 在途请求永久留在宿主更新锁里（#335）。
        entry.close();
      };
      if (request.signal.aborted) drop();
      else request.signal.addEventListener('abort', drop, { once: true });
    },
    cancel() {
      if (client) channel.remove(client);
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    },
  });
}

/** connection 服务里我们用到的最小面。 */
export interface ConnectionLike {
  fetch?: { register(route: {
    path: string; methods: string[]; requestBody: 'buffered';
    fetch: (request: Request) => Promise<Response> | Response;
  }): () => Promise<void> | void };
  requestRejection?: (request: unknown) => number | undefined;
  /** 0.3 起用 admit 取代 requestRejection；路由认证交给宿主（注册时声明 `auth: 'required'`）。 */
  admit?: (request: unknown) => unknown;
}

/** 本机来源判据能看到的最小请求面（裸 node req 的子集；测试直接造这个形状）。 */
export interface LocalSourceRequest {
  headers: { host?: string | string[] | undefined; origin?: string | string[] | undefined };
  socket?: { remoteAddress?: string | undefined } | undefined;
}

const LOOPBACK_V4 = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

/** 回环主机名：`localhost`（含子域）、`127.0.0.0/8`、`::1`（含 `::ffff:127.x` 映射形）。 */
function isLoopbackHostName(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower === 'localhost' || lower.endsWith('.localhost')) return true;
  if (lower === '::1') return true;
  const v4 = lower.startsWith('::ffff:') ? lower.slice('::ffff:'.length) : lower;
  return LOOPBACK_V4.test(v4);
}

/** 拆 Host 权威：`[::1]:3000` / `127.0.0.1:3000` / `localhost`。拆不开（带 @、空段）返回 undefined。 */
function splitAuthority(authority: string): { host: string; port: string | undefined } | undefined {
  if (!authority || authority.includes('@') || authority.includes('/')) return undefined;
  if (authority.startsWith('[')) {
    const close = authority.indexOf(']');
    if (close < 0) return undefined;
    const host = authority.slice(1, close);
    const rest = authority.slice(close + 1);
    if (rest === '') return { host, port: undefined };
    if (!rest.startsWith(':') || rest.length < 2) return undefined;
    return { host, port: rest.slice(1) };
  }
  const parts = authority.split(':');
  if (parts.length > 2 || parts.some((part) => part === '')) return undefined;
  return { host: parts[0], port: parts[1] };
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * 本机来源判据（CR-T2-004）：`connection` 拿不到时裸路由的唯一鉴权。
 * 纯函数，判据只写这一份；返回 403 表示拒（不建流、不注册订阅者），
 * undefined 表示放行。放行条件（缺一不可）：
 *
 *   1. Host 是回环权威（`localhost` / `127.0.0.0/8` / `::1`，可带端口）；
 *   2. Origin 在场时必须与 Host 同一权威（跨站 Origin 拒；Origin 缺失**不**放宽）；
 *   3. peer 地址在场时必须是回环地址（非回环 peer 拒；peer 未知时只靠 Host/Origin 判）。
 */
export function localSourceRejection(req: LocalSourceRequest): number | undefined {
  const hostRaw = firstHeader(req.headers.host);
  const host = hostRaw ? splitAuthority(hostRaw) : undefined;
  if (!host || !isLoopbackHostName(host.host)) return 403;
  const originRaw = firstHeader(req.headers.origin);
  if (originRaw !== undefined) {
    let origin: URL;
    try {
      origin = new URL(originRaw);
    } catch {
      return 403;
    }
    const originHost = origin.hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase();
    if (originHost !== host.host.toLowerCase()) return 403;
    const originPort = origin.port || (origin.protocol === 'https:' ? '443' : '80');
    const hostPort = host.port || '80';
    if (originPort !== hostPort) return 403;
  }
  const peer = req.socket?.remoteAddress;
  if (peer !== undefined && !isLoopbackHostName(peer)) return 403;
  return undefined;
}

/** 注册路 A。返回 disposer；`register` 抛异常时**不**吞掉（调用方决定是否退到路 B）。 */
export function registerStreamRoute(
  connection: ConnectionLike, channel: PushChannel, path = EVENTS_PATH, preferredPath?: () => string | undefined,
): () => Promise<void> | void {
  const registry = connection.fetch;
  if (!registry || typeof registry.register !== 'function') throw new Error('connection 上没有 fetch.register');
  return registry.register({
    path,
    // 只声明 GET：HEAD 会在载体里被当成「有 body 的请求」一直吊着（见文件头注释）
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request: Request) => {
      try {
        const redirect = preferredPath?.();
        if (redirect) return new Response(null, { status: 307, headers: { location: redirect } });
        return streamResponse(channel, request);
      } catch (error) {
        return new Response(`studymate: 建不了事件流：${error instanceof Error ? error.message : String(error)}`, { status: 500 });
      }
    },
  });
}

/* ── 路 B：`ctx.webServer.register` 的裸 node 处理器 ─────────────────────── */

export function registerWebRoute(
  webServer: { register(route: {
    kind: 'exact'; path: string;
    handler: (req: IncomingMessage, res: ServerResponse) => void;
    auth?: 'required';
  }): () => void },
  channel: PushChannel,
  connection: ConnectionLike | undefined,
  path = FALLBACK_EVENTS_PATH,
): () => void {
  // 0.3 的 WebRoute 有 auth 字段（默认 required），宿主按 Peer 判；0.2 没有，只能自己判。
  const hostAuthenticates = typeof connection?.requestRejection !== 'function'
    && typeof connection?.admit === 'function';
  return webServer.register({
    kind: 'exact',
    path,
    ...(hostAuthenticates ? { auth: 'required' as const } : {}),
    handler: (req, res) => {
      if (req.method !== 'GET') {
        res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('method not allowed');
        return;
      }
// 这条路不在 /api 围栏里（§6.5 的原话）：认证自己判。
      // 0.3 宿主由上面声明的 auth: 'required' 判（hostAuthenticates），宿主已判就不再套本机来源判据
      // ——否则宿主认证通过的非回环访问会被误拒 403（#382 × #363）。
      if (!hostAuthenticates) {
        if (typeof connection?.requestRejection === 'function') {
          // 旧宿主有判据：拒码原样透出；本机来源判据不经过这个分支（#361 验收 1）
          const rejection = connection.requestRejection(req);
          if (rejection !== undefined) { res.writeHead(rejection); res.end(); return; }
        } else {
          // connection 缺失（或两种判据都给不出）：裸路由不再直接放行，只放行本机来源（CR-T2-004）
          const rejection = localSourceRejection(req);
          if (rejection !== undefined) { res.writeHead(rejection); res.end(); return; }
        }
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      });
      let open = true;
      const entry: SseClient = {
        send(text) { if (!open) return; try { res.write(text); } catch { open = false; } },
        close() { if (!open) return; open = false; try { res.end(); } catch { /* 已经断了 */ } },
      };
      channel.add(entry);
      entry.send(sseGreeting());
      res.on('close', () => { open = false; channel.remove(entry); });
    },
  });
}
