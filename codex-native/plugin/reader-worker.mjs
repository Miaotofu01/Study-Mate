import fs from 'node:fs';
import path from 'node:path';
import {registerHooks} from 'node:module';
import {parentPort} from 'node:worker_threads';
import {Response} from './adapter.mjs';
import {readerRoutes} from './reader-contract.mjs';

// Resolve only imports made by the original sidecar. Its data routes, format
// checks, static assets, grading and version conflicts remain upstream code.
const entry = new URL('./sidecar.mjs', import.meta.url);
const hooks = registerHooks({
  resolve(name, context, next) {
    if (context.parentURL === entry.href) {
      if (name === 'sidecar_sdk') return next('./adapter.mjs', context);
      if (name.startsWith('./engine/')) return next('./' + name.slice('./engine/'.length), context);
    }
    return next(name, context);
  },
});
const {createReaderApp} = await import(entry.href).finally(() => hooks.deregister());
const app = createReaderApp();
const preload = fs.readFileSync(new URL('./preload.js', import.meta.url));
app.page('/preload.js', () => preload);

const allowed = new Set(readerRoutes);
for (const route of app.routes.keys()) {
  if (route.includes('/api/') && !allowed.delete(route) &&
      !route.startsWith('GET /api/studymate/math/')) throw Error('未知的阅读器接口 ' + route);
}
if (allowed.size) throw Error('阅读器缺少接口 ' + [...allowed].join(', '));

const workspace = process.env.STUDYMATE_WORKSPACE;
const subjects = path.join(workspace, '.learning', 'subjects');
function verifyWorkspace() {
  // If this workspace disappears, never let Antigravity fall back to another.
  if (!fs.lstatSync(subjects, {throwIfNoEntry: false})?.isDirectory() ||
      path.relative(fs.realpathSync.native(subjects), subjects)) {
    throw Error('学习工作区已变更，请重新启动阅读器。');
  }
}
verifyWorkspace();
parentPort.on('message', async ({id, route, data}) => {
  try {
    if (route.includes('/api/')) verifyWorkspace();
    const result = await app.routes.get(route)(data);
    if (result instanceof Response) {
      const {status, contentType, body} = result;
      parentPort.postMessage({id, response: {status, contentType}, body});
    } else parentPort.postMessage({id, body: result});
  } catch {
    parentPort.postMessage({id, failed: true});
  }
});
parentPort.postMessage({ready: [...app.routes.keys()]});
