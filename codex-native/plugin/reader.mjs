import path from 'node:path';
import {Worker} from 'node:worker_threads';
import {Response} from './adapter.mjs';

// A reader has its own env, task registry and engine globals. No process-wide
// workspace override, DSH discovery or task sharing between concurrent readers.
export function createReaderApp({workspace, notes}) {
  if (!path.isAbsolute(workspace) || !path.isAbsolute(notes)) {
    throw Error('学习工作区和笔记目录必须为绝对路径。');
  }
  const routes = new Map();
  const pending = new Map();
  let worker, seq = 0, stopped = false, termination;

  function request(route, data) {
    if (stopped) throw Error('阅读服务已关闭。');
    const id = ++seq;
    return new Promise((resolve, reject) => {
      worker.postMessage({id, route, data});
      pending.set(id, {resolve, reject});
    });
  }

  function close(error = Error('阅读服务已关闭。')) {
    if (stopped) return termination;
    stopped = true;
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
    termination = worker?.terminate();
    return termination;
  }

  async function prepare(onFailure) {
    if (worker || stopped) throw Error('请为每个阅读服务创建独立的实例。');
    // Worker env keys are case-sensitive even on Windows. Normalise Path/PATH
    // so the lab runner can find the same shell as the launcher.
    const env = {...process.env};
    if (process.platform === 'win32') {
      for (const name of Object.keys(env)) if (name.toUpperCase() === 'PATH') delete env[name];
      env.PATH = process.env.PATH ?? '';
    }
    worker = new Worker(new URL('./reader-worker.mjs', import.meta.url), {
      execArgv: ['--disable-warning=ExperimentalWarning'],
      env: {
        ...env,
        DSH_HOME: path.join(workspace, '.learning', 'codex-runtime'),
        STUDYMATE_WORKSPACE: workspace,
        STUDYMATE_NOTES_HOME: notes,
        STUDYMATE_SIDECAR_NO_AUTORUN: '1',
      },
    });
    try {
      await new Promise((resolve, reject) => {
        const fail = error => {
          clearTimeout(timer);
          if (stopped) return;
          reject(error);
          close(error);
          onFailure();
        };
        const timer = setTimeout(() => fail(Error('阅读器启动超时。')), 30_000);
        worker.once('error', fail);
        worker.once('exit', code => {
          clearTimeout(timer);
          fail(Error('阅读器工作线程退出，状态码 ' + code));
        });
        worker.on('message', ({ready, id, failed, response, body}) => {
          if (ready) {
            clearTimeout(timer);
            for (const route of ready) routes.set(route, data => request(route, data));
            resolve();
            return;
          }
          const entry = pending.get(id);
          if (!entry) return;
          pending.delete(id);
          if (failed) return entry.reject(Error('无法处理阅读请求。'));
          const result = body instanceof Uint8Array ? Buffer.from(body) : body;
          entry.resolve(response ? new Response(result, response) : result);
        });
      });
    } catch (error) {
      await close(error);
      throw error;
    }
  }
  return {workspace, routes, prepare, close};
}
