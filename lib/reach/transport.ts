/* ─────────────────────────────────────────────────────────────────────────
   StudyMate · 核验域 —— 一次 HTTP 探测怎么发出去

   为什么不用 `fetch`：本包**零运行时依赖**（`scripts/tests/test_architecture_boundaries.mjs`
   的 `package: false` 一路禁到 import 裸包），而 `fetch` 不支持按请求指定代理——Node 自带的
   环境变量代理由 `NODE_USE_ENV_PROXY` 那条路走，只有 ≥24 有，而本包支持 ^22.19。
   所以这里直接用 `node:net` / `node:tls` 发一条 HTTP/1.1 GET：四个分支（直连／代理 ×
   http／https）共用同一套读写逻辑，判据全在盘上，测试里用一个真的 loopback 服务器就能验。

   **只要响应头**：读到 `\r\n\r\n` 就断连接、不看正文。核的是「这个链接还能不能打开」，
   不是「内容有没有变」——正文留给上游的抓取环节（那是另一件事）。

   **永远 resolve，不抛**：连不上、超时、证书过不了都是**结果的一种**，不是异常。
   调用方按事实字段判断，与实验域那条「跑命令永远 resolve」同一个姿势。
   ───────────────────────────────────────────────────────────────────────── */

import net from 'node:net';
import tls from 'node:tls';
import dns from 'node:dns/promises';

/**
 * 走哪条路。`未探` = **这一轮一条都没真探过**：清单里没有 http(s) 链接、全部命中缓存、
 * `offline` 没发请求，或墙上预算在第一条之前就用完。那时「走的是哪条路」无从谈起，
 * 如实报 `未探`——它不是「直连」的同义词。
 */
export type RouteName = '直连' | '代理' | '未探';

export interface ProxyTarget {
  readonly host: string;
  readonly port: number;
}

export interface RequestResult {
  /** 2xx／3xx 算打得开；4xx／5xx 与连接层面失败都算打不开。 */
  readonly ok: boolean;
  /** HTTP 状态码；连状态行都没拿到时是 0。 */
  readonly status: number;
  readonly statusText: string;
  readonly contentType: string;
  /** 拿不到状态行时一句人读的原因；成功时是空串。 */
  readonly note: string;
  /** true = 连接层面就失败了（不是服务器回了 4xx／5xx）。路由表靠它决定要不要换条路重试。 */
  readonly transport: boolean;
}

const USER_AGENT = 'StudyMate-reach/1.0';
const HEADER_CAP = 8192;
const DEFAULT_PROXY_PORT = 80;

/* ── 出站地址段判据（CR-T5-002）─────────────────────────────────────────
   核验工具默认只允许探测公网地址：环回 / 私网 / 链路本地 / 云元数据等非公网
   目标在建连前一律拒绝。判据收成纯函数：字面 IP 直接归类，域名先解析、对
   **每一个**解析 IP 再归一次类。解析失败或段判定拿不准按 fail-closed 拒。

   白名单是显式放行的唯一入口：清单里写的链接永远只是探测输入，不构成放行
   声明；白名单只作为运行时判据的输入，改变不了默认拒绝。 */

/** 被拒段的内部标签（只进日志 / 测试断言，不回灌给调用方结果）。 */
type BlockedSegment =
  | 'loopback4' | 'loopback6' | 'linklocal4' | 'metadata'
  | 'private10' | 'private172' | 'private192168' | 'privateUla'
  | 'unspecified4' | 'unspecified6' | 'multicast4' | 'multicast6' | 'broadcast'
  | 'linklocal6';

/** 拒绝时回给调用方的通用话术：不回显任何内部网络拓扑细节，只给可照做的建议。 */
const EGRESS_DENIED_NOTE = '出站策略拒绝：目标落在环回 / 私网 / 链路本地 / 云元数据等非公网地址段；'
  + '请换成公网可访问的来源，校内显式登记的资源需由管理员加入出站白名单后再探测。';

/** 解析一个 IPv4 字面量；含非常规写法（非十进制、越界段）一律返回 null。 */
function parseIpv4Literal(ip: string): number[] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => Number(part));
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return null;
  return octets;
}

/** 识别 IPv4 映射的 IPv6（`::ffff:a.b.c.d`），取出内嵌 v4；不是返回 null。 */
function mappedIpv4(ip: string): string | null {
  const match = /^::ffff:(\d+(?:\.\d+){3})$/i.exec(ip);
  return match === null ? null : (match[1] ?? null);
}

/** 一个 IP 落到哪个被拒段；公网或判不出返回 null。 */
export function blockedSegmentOf(ip: string): BlockedSegment | null {
  const bare = ip.split('%')[0]; // 剥掉 IPv6 zone id（`fe80::1%eth0`）
  const family = net.isIP(bare);
  if (family === 0) return null;

  if (family === 4) {
    const octets = parseIpv4Literal(bare);
    if (octets === null) return null;
    const [a, b] = octets;
    if (a === 127) return 'loopback4';
    if (a === 169 && b === 254) return bare === '169.254.169.254' ? 'metadata' : 'linklocal4';
    if (a === 10) return 'private10';
    if (a === 172 && b >= 16 && b <= 31) return 'private172';
    if (a === 192 && b === 168) return 'private192168';
    if (a === 0) return 'unspecified4';
    if (a >= 224) return 'multicast4';
    if (bare === '255.255.255.255') return 'broadcast';
    return null;
  }

  const mapped = mappedIpv4(bare);
  if (mapped !== null) return blockedSegmentOf(mapped);

  if (bare === '::1') return 'loopback6';
  if (bare === '::') return 'unspecified6';
  const firstGroup = bare.split(':')[0] ?? '';
  const high = Number.parseInt(firstGroup, 16);
  if (Number.isNaN(high)) return null;
  if ((high & 0xffc0) === 0xfe80) return 'linklocal6';
  if ((high & 0xfe00) === 0xfc00) return 'privateUla';
  if ((high & 0xff00) === 0xff00) return 'multicast6';
  return null;
}

/** 白名单原始串：逗号 / 空白分隔，小写去空。默认空 = 不放行任何非公网目标。 */
export function parseEgressAllowlist(raw: string | undefined): ReadonlySet<string> {
  if (typeof raw !== 'string') return new Set();
  const entries = raw.split(/[\s,]+/).map((entry) => entry.trim().toLowerCase()).filter((entry) => entry !== '');
  return new Set(entries);
}

/** 判断一条白名单条目是否覆盖一个 IP 字面量（支持精确 IP 与 CIDR）。 */
function entryCoversIp(entry: string, ip: string): boolean {
  if (entry === ip) return true;
  const slash = entry.indexOf('/');
  if (slash < 0) return false;
  const base = entry.slice(0, slash);
  const prefix = Number.parseInt(entry.slice(slash + 1), 10);
  if (net.isIP(base) === 0 || net.isIP(base) !== net.isIP(ip) || !Number.isInteger(prefix)) return false;
  if (net.isIP(base) === 4) return inV4Cidr(base, prefix, ip);
  return inV6Cidr(base, prefix, ip);
}

function inV4Cidr(base: string, prefix: number, ip: string): boolean {
  if (prefix < 0 || prefix > 32) return false;
  const baseOctets = parseIpv4Literal(base);
  const ipOctets = parseIpv4Literal(ip);
  if (baseOctets === null || ipOctets === null) return false;
  for (let bit = 0; bit < prefix; bit += 1) {
    const byte = Math.floor(bit / 8);
    const mask = 1 << (7 - (bit % 8));
    if (((baseOctets[byte] ?? 0) & mask) !== ((ipOctets[byte] ?? 0) & mask)) return false;
  }
  return true;
}

function inV6Cidr(base: string, prefix: number, ip: string): boolean {
  if (prefix < 0 || prefix > 128) return false;
  const toBig = (addr: string): bigint | null => {
    const groups = addr.split(':');
    if (groups.length !== 8) return null;
    const value = groups.map((group) => Number.parseInt(group, 16));
    if (value.some((group) => Number.isNaN(group) || group < 0 || group > 0xffff)) return null;
    return value.reduce((acc, group) => (acc << 16n) + BigInt(group), 0n);
  };
  const baseBig = toBig(base);
  const ipBig = toBig(ip);
  if (baseBig === null || ipBig === null) return false;
  const mask = prefix === 0 ? 0n : ((1n << 128n) - 1n) << (128n - BigInt(prefix));
  return (baseBig & mask) === (ipBig & mask);
}

/** 白名单是否命中目标主机名或任一解析 IP。 */
function allowlistAllows(allow: ReadonlySet<string>, hostname: string, ips: readonly string[]): boolean {
  const host = hostname.toLowerCase();
  for (const entry of allow) {
    if (entry === host) return true;
    if (ips.some((ip) => entryCoversIp(entry, ip))) return true;
  }
  return false;
}

/** 一次解析的结果：放行时给出可直连的校验 IP（可能为 null，保留原 hostname 建连）。 */
export type EgressVerdict =
  | { readonly allowed: true; readonly connectIp: string | null }
  | { readonly allowed: false; readonly note: string };

async function defaultResolve(hostname: string): Promise<readonly string[]> {
  const records = await dns.lookup(hostname, { all: true, verbatim: true });
  return records.map((record) => record.address);
}

/**
 * 出站闸：建连前判目标该不该碰。
 *  - 字面 IP：直接归类；
 *  - 域名：解析一次，全部解析 IP 过同一套判据，任一落拒段即拒。
 * 解析器可注入（测试打桩，不真查 DNS）；默认走 `node:dns/promises` 的 lookup。
 */
export async function checkEgressTarget(
  hostname: string,
  allow: ReadonlySet<string>,
  resolve?: (hostname: string) => Promise<readonly string[]>,
): Promise<EgressVerdict> {
  if (net.isIP(hostname) !== 0) {
    if (allowlistAllows(allow, hostname, [hostname])) return { allowed: true, connectIp: null };
    if (blockedSegmentOf(hostname) !== null) return { allowed: false, note: EGRESS_DENIED_NOTE };
    return { allowed: true, connectIp: null };
  }

  let addresses: readonly string[];
  try {
    addresses = await (resolve ?? defaultResolve)(hostname);
  } catch {
    return { allowed: false, note: 'DNS 解析不了' };
  }
  if (addresses.length === 0) return { allowed: false, note: 'DNS 解析不了' };
  if (allowlistAllows(allow, hostname, addresses)) {
    return { allowed: true, connectIp: addresses[0] ?? null };
  }
  for (const address of addresses) {
    // 解析回来的既不是规范 IP、又落到拒段，都按 fail-closed 拒。
    if (net.isIP(address) === 0 || blockedSegmentOf(address) !== null) {
      return { allowed: false, note: EGRESS_DENIED_NOTE };
    }
  }
  return { allowed: true, connectIp: addresses[0] ?? null };
}

/** 认 `<主机>:<端口>` 与带 scheme 的写法；认不出来就是 null（当没配代理）。 */
export function parseProxy(raw: string | undefined | null): ProxyTarget | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (text === '') return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`;
  try {
    const url = new URL(withScheme);
    const port = url.port === '' ? DEFAULT_PROXY_PORT : Number.parseInt(url.port, 10);
    if (url.hostname === '' || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host: url.hostname, port };
  } catch {
    return null;
  }
}

/**
 * 代理从标准环境变量来，参数可以临时覆盖一个。
 * **不硬编码端口、不试探本机常见端口**——那一场角色自己摸出 `127.0.0.1:2080` 才通上一部分站，
 * 那是它的临时手段，不该变成引擎的行为。
 */
export function proxyFromEnv(
  env: Record<string, string | undefined>,
  override?: string | undefined,
): ProxyTarget | null {
  return parseProxy(override)
    ?? parseProxy(env['HTTPS_PROXY']) ?? parseProxy(env['https_proxy'])
    ?? parseProxy(env['HTTP_PROXY']) ?? parseProxy(env['http_proxy'])
    ?? parseProxy(env['ALL_PROXY']) ?? parseProxy(env['all_proxy']);
}

/** 连接层面的失败翻成一句人读的话。 */
function classify(error: NodeJS.ErrnoException): string {
  const code = error.code ?? '';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'DNS 解析不了';
  if (code === 'ECONNREFUSED') return '连不上（连接被拒）';
  if (code === 'ECONNRESET') return '连不上（连接被重置）';
  if (code === 'ETIMEDOUT') return '超时';
  if (code === 'EPROTO') return 'TLS 握手失败';
  if (code.startsWith('CERT') || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'
    || code === 'DEPTH_ZERO_SELF_SIGNED_CERT' || code === 'ERR_TLS_CERT_ALTNAME_INVALID') {
    return '证书过不了';
  }
  return `连不上（${code === '' ? error.message : code}）`;
}

/**
 * 探一个 URL。`route: '代理'` 时 `proxy` 不能是 null（那是调用方的编排错误，按连接失败报）。
 */
export function requestOnce(
  url: URL,
  options: {
    readonly route: RouteName;
    readonly proxy: ProxyTarget | null;
    readonly timeoutMs: number;
    readonly signal?: AbortSignal | undefined;
    /** 显式放行的主机名 / IP / CIDR 列表（出站白名单）；默认空，不放行非公网目标。 */
    readonly allowHosts?: ReadonlySet<string> | undefined;
    /** 可注入的 DNS 解析器（测试打桩用）；默认走本机 lookup。 */
    readonly resolve?: (hostname: string) => Promise<readonly string[]>;
  },
): Promise<RequestResult> {
  const { route, proxy, timeoutMs, signal } = options;
  return new Promise<RequestResult>((resolve) => {
    let settled = false;
    let buffer = '';
    let timer: ReturnType<typeof setTimeout> | null = null;
    let onAbort: (() => void) | null = null;
    const sockets: net.Socket[] = [];

    const finish = (result: RequestResult): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      if (onAbort !== null && signal !== undefined) signal.removeEventListener('abort', onAbort);
      for (const socket of sockets) socket.destroy();
      resolve(result);
    };
    const fail = (note: string): void => finish({
      ok: false, status: 0, statusText: '', contentType: '', note, transport: true,
    });
    const open = (status: number, statusText: string, contentType: string): void => finish({
      ok: status >= 200 && status < 400, status, statusText, contentType, note: '', transport: false,
    });

    if (signal?.aborted === true) {
      fail('已取消');
      return;
    }
    if (route === '代理' && proxy === null) {
      fail('要走走代理，但没有可用的代理地址');
      return;
    }

    /** 出站闸通过后真正建连：直连分支用校验过的 IP 建连，Host 头与 SNI 仍保留原 hostname。 */
    const proceed = (connectIp: string | null): void => {
      const secure = url.protocol === 'https:';
      const port = url.port === '' ? (secure ? 443 : 80) : Number.parseInt(url.port, 10);
      const viaProxy = route === '代理' && proxy !== null;
      // 走代理发 http 要给**绝对 URI**（转发代理的规矩）；其余三种情况都是原始请求行。
      const requestText = viaProxy && !secure
        ? `GET ${url.href} HTTP/1.1\r\nHost: ${url.host}\r\nUser-Agent: ${USER_AGENT}\r\nAccept: */*\r\nConnection: close\r\n\r\n`
        : `GET ${url.pathname}${url.search} HTTP/1.1\r\nHost: ${url.host}\r\nUser-Agent: ${USER_AGENT}\r\nAccept: */*\r\nConnection: close\r\n\r\n`;

      const track = (socket: net.Socket): net.Socket => {
        sockets.push(socket);
        return socket;
      };

      const onHeaders = (chunk: Buffer): void => {
        buffer += chunk.toString('latin1');
        const end = buffer.indexOf('\r\n\r\n');
        if (end < 0) {
          if (buffer.length > HEADER_CAP) fail('响应头超过上限');
          return;
        }
        const lines = buffer.slice(0, end).split('\r\n');
        const statusLine = lines[0] ?? '';
        const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})\s*(.*)$/.exec(statusLine);
        if (match === null) {
          fail(`状态行读不出来：${statusLine.slice(0, 60)}`);
          return;
        }
        let contentType = '';
        for (const line of lines.slice(1)) {
          const colon = line.indexOf(':');
          if (colon > 0 && line.slice(0, colon).toLowerCase() === 'content-type') {
            contentType = line.slice(colon + 1).trim();
          }
        }
        open(Number.parseInt(match[1] ?? '0', 10), (match[2] ?? '').trim(), contentType);
      };

      /** 给一个已经连上的 socket 挂读写。**只挂一次**——重复挂会让同一个失败报两遍。 */
      const listen = (socket: net.Socket): void => {
        socket.setNoDelay(true);
        socket.on('data', onHeaders);
        socket.on('error', (error: Error) => fail(classify(error as NodeJS.ErrnoException)));
        socket.on('close', () => {
          if (!settled) fail('连接提前关闭');
        });
      };

      if (viaProxy && secure && proxy !== null) {
        // https 走代理：先 CONNECT 打通隧道，再在隧道上做 TLS 握手（这就是手写这一段的原因）。
        // 注意：代理自身会再解析一次目标域名，本工具约束不到代理侧解析——残留的重绑定窗口
        // 在 PR 遗留风险里如实登记（见 issue #356 策略 §3）。
        const proxySocket = track(net.connect({ host: proxy.host, port: proxy.port }));
        const authority = `${url.hostname}:${port}`;
        let tunnel = '';
        let tunnelling = true;
        proxySocket.on('error', (error: Error) => fail(classify(error as NodeJS.ErrnoException)));
        proxySocket.on('close', () => {
          if (!settled && tunnelling) fail('代理提前关闭了连接');
        });
        proxySocket.on('connect', () => {
          proxySocket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nUser-Agent: ${USER_AGENT}\r\n\r\n`);
        });
        proxySocket.on('data', (chunk: Buffer) => {
          if (!tunnelling) return;
          tunnel += chunk.toString('latin1');
          const end = tunnel.indexOf('\r\n\r\n');
          if (end < 0) {
            if (tunnel.length > HEADER_CAP) fail('代理的响应头超过上限');
            return;
          }
          tunnelling = false;
          proxySocket.removeAllListeners('data');
          const statusLine = tunnel.slice(0, end).split('\r\n')[0] ?? '';
          if (!/^HTTP\/\d(?:\.\d)?\s+200\b/.test(statusLine)) {
            fail(`代理不开隧道（${statusLine.slice(0, 60)}）`);
            return;
          }
          const secureSocket = track(tls.connect({ socket: proxySocket, servername: url.hostname }));
          listen(secureSocket);
          secureSocket.on('secureConnect', () => secureSocket.write(requestText));
        });
        return;
      }

      if (secure) {
        const socket = track(tls.connect({ host: connectIp ?? url.hostname, port, servername: url.hostname }));
        listen(socket);
        socket.on('secureConnect', () => socket.write(requestText));
      } else {
        const host = viaProxy && proxy !== null ? proxy.host : (connectIp ?? url.hostname);
        const target = viaProxy && proxy !== null ? proxy.port : port;
        const socket = track(net.connect({ host, port: target }));
        listen(socket);
        socket.on('connect', () => socket.write(requestText));
      }

      timer = setTimeout(() => fail(`超时（${timeoutMs} ms）`), timeoutMs);
      if (signal !== undefined) {
        onAbort = () => fail('已取消');
        signal.addEventListener('abort', onAbort, { once: true });
      }
    };

    // 出站闸：字面 IP 与解析后 IP 都过一遍段判据；解析失败 / 判不准一律拒（fail-closed）。
    void checkEgressTarget(url.hostname, options.allowHosts ?? new Set(), options.resolve)
      .then((verdict) => {
        if (!verdict.allowed) {
          fail(verdict.note);
          return;
        }
        proceed(verdict.connectIp);
      })
      .catch((error: unknown) => fail(classify(error as NodeJS.ErrnoException)));
  });
}
