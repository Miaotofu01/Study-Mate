// #361（CR-T2-004）：`connection` 缺失时裸 SSE 路由不再直接放行。
//   · 有 connection 且带 requestRejection：拒码原样透出，本机来源判据不经过该分支；
//   · connection 缺失：只放行本机来源（Host 回环权威 + Origin 与 Host 同权威 + peer 回环），
//     其余一律 403，且不建流、不注册订阅者。
// 判据本身是 `lib/watch/channel.ts` 里的纯函数 `localSourceRejection`，这里先直接钉它，
// 再走真 HTTP 钉整条处理器（判据 + 建流 + 订阅注册）。
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const channel = await import(pathToFileURL(path.join(ROOT, 'lib/watch/channel.ts')).href);

/** 起一个真 HTTP 服务；`handler(req, res)` 自己写响应。 */
async function serve(handler) {
  const server = http.createServer((req, res) => { void handler(req, res); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** 发一个可定制 Host/Origin 的裸请求（fetch 不让改 Host，这里必须用 http.request）。
 * 收到第一块数据或流结束即 resolve；SSE 流不会自己结束，调用方用返回的 `cancel` 断开。 */
function rawRequest(port, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/plugins/studymate/events', method, headers }, (res) => {
      let text = '';
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve({ status: res.statusCode, text, cancel: () => req.destroy() });
      };
      res.on('data', (chunk) => { text += chunk; done(); });
      res.on('end', done);
    });
    req.on('error', reject);
    req.setTimeout(5000, () => reject(new Error('请求超时')));
    req.end();
  });
}

/** 挂一条裸路由，返回 handler 与它背后的通道（能数订阅者）。 */
function mountBareRoute(connection) {
  const push = channel.createChannel();
  let handler;
  let route;
  channel.registerWebRoute({
    register(registered) { route = registered; handler = registered.handler; return () => {}; },
  }, push, connection);
  return { handler, push, route };
}

test('判据是纯函数：三种回环 Host 放行', () => {
  for (const [host, peer] of [
    ['localhost:3000', '127.0.0.1'],
    ['127.0.0.1:3000', '127.0.0.1'],
    ['[::1]:3000', '::1'],
  ]) {
    assert.equal(
      channel.localSourceRejection({ headers: { host }, socket: { remoteAddress: peer } }),
      undefined,
      `${host} 该放行`,
    );
  }
  // Host 不带端口也算回环权威；peer 未知时只靠 Host/Origin 判
  assert.equal(channel.localSourceRejection({ headers: { host: 'localhost' } }), undefined);
  assert.equal(channel.localSourceRejection({ headers: { host: 'LOCALHOST:3000' } }), undefined);
});

test('判据是纯函数：外部 Host 一律拒，Origin 缺失不放宽', () => {
  for (const host of ['evil.example.com', '192.168.1.10', '8.8.8.8', 'localhost.evil.com', '127.0.0.1.evil.com']) {
    assert.equal(
      channel.localSourceRejection({ headers: { host }, socket: { remoteAddress: '127.0.0.1' } }),
      403,
      `${host} 该拒`,
    );
  }
  // Host 缺失也拒
  assert.equal(channel.localSourceRejection({ headers: {} }), 403);
});

test('判据是纯函数：Origin 与 Host 权威不一致拒，同权威放行', () => {
  const base = { headers: { host: 'localhost:3000' }, socket: { remoteAddress: '127.0.0.1' } };
  // 跨站 Origin
  assert.equal(channel.localSourceRejection({ ...base, headers: { host: 'localhost:3000', origin: 'http://evil.example.com' } }), 403);
  // 同 host 不同端口
  assert.equal(channel.localSourceRejection({ ...base, headers: { host: 'localhost:3000', origin: 'http://localhost:4000' } }), 403);
  // 同权威放行
  assert.equal(channel.localSourceRejection({ ...base, headers: { host: 'localhost:3000', origin: 'http://localhost:3000' } }), undefined);
  assert.equal(channel.localSourceRejection({ ...base, headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' } }), undefined);
  // Origin 坏形状拒
  assert.equal(channel.localSourceRejection({ ...base, headers: { host: 'localhost:3000', origin: 'null' } }), 403);
  assert.equal(channel.localSourceRejection({ ...base, headers: { host: 'localhost:3000', origin: 'not a url' } }), 403);
});

test('判据是纯函数：非回环 peer 拒', () => {
  assert.equal(
    channel.localSourceRejection({ headers: { host: 'localhost:3000' }, socket: { remoteAddress: '192.168.1.5' } }),
    403,
  );
  assert.equal(
    channel.localSourceRejection({ headers: { host: 'localhost:3000' }, socket: { remoteAddress: '::ffff:192.168.1.5' } }),
    403,
  );
  // ::ffff:127.x 映射形是回环
  assert.equal(
    channel.localSourceRejection({ headers: { host: 'localhost:3000' }, socket: { remoteAddress: '::ffff:127.0.0.1' } }),
    undefined,
  );
});

test('处理器：connection 在时 requestRejection 原样透出，本机判据不经过该分支', async (t) => {
  const connection = { requestRejection: (req) => (req.headers.cookie ? undefined : 401) };
  const { handler, push } = mountBareRoute(connection);
  const server = await serve(handler);
  t.after(() => server.close());

  // 没会话：拒码原样透出
  assert.equal((await rawRequest(server.port)).status, 401);
  assert.equal(push.size(), 0);

  // 有会话：放行；即使 Host 是外部域名也不走本机判据（connection 的判定说了算）
  const allowed = await rawRequest(server.port, { headers: { cookie: 'a=b', host: 'evil.example.com' } });
  assert.equal(allowed.status, 200);
  assert.match(allowed.text, /studymate connected/);
  assert.equal(push.size(), 1);
  allowed.cancel();
});

test('处理器：0.3 宿主声明了路由级认证时不再套本机来源判据（避免误拒已认证的非回环访问）', async (t) => {
  const connection = { admit: () => ({ kind: 'allow' }) };
  const { handler, push, route } = mountBareRoute(connection);
  assert.equal(route.auth, 'required', '0.3 由宿主按 Peer 判认证');
  const server = await serve(handler);
  t.after(() => server.close());

  // 宿主已认证：Host 不是回环权威（反代域名 / 局域网地址）也照常建流，本机来源判据不经过该分支。
  const allowed = await rawRequest(server.port, { headers: { host: 'dsh.example.com:3080' } });
  assert.equal(allowed.status, 200);
  assert.match(allowed.text, /studymate connected/);
  assert.equal(push.size(), 1);
  allowed.cancel();
});

test('处理器：connection 缺失时本机来源放行建流，外部来源 403 且不注册订阅者', async (t) => {
  const { handler, push } = mountBareRoute(undefined);
  const server = await serve(handler);
  t.after(() => server.close());
  const endpoint = `http://127.0.0.1:${server.port}/plugins/studymate/events`;

  // 外部 Host：403，不建流，不注册
  const denied = await rawRequest(server.port, { headers: { host: 'evil.example.com' } });
  assert.equal(denied.status, 403);
  assert.equal(denied.text, '');
  assert.equal(push.size(), 0);

  // 跨站 Origin：403，不注册
  const crossSite = await rawRequest(server.port, {
    headers: { host: 'localhost:3000', origin: 'http://evil.example.com' },
  });
  assert.equal(crossSite.status, 403);
  assert.equal(push.size(), 0);

  // 本机来源：200 建流，注册一个订阅者；断开后摘掉
  const response = await fetch(endpoint, { headers: { accept: 'text/event-stream' } });
  assert.equal(response.status, 200);
  assert.equal(push.size(), 1);
  const reader = response.body.getReader();
  const first = await reader.read();
  assert.match(new TextDecoder().decode(first.value), /studymate connected/);
  await reader.cancel();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(push.size(), 0);
});
