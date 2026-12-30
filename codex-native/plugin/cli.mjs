import fs from 'node:fs';
import path from 'node:path';
import {createInterface} from 'node:readline/promises';

const output = data => console.log(JSON.stringify(data, null, 2));
const help = [
  'StudyMate · Codex',
  'node cli.mjs [--workspace <绝对路径>] <命令>',
  '  init                     初始化学习目录，保留已有内容',
  '  status / doctor          只读检查路径、版本、课程、笔记格式和待答数量',
  '  reader [--labs]          本机阅读器，实验模式需交互确认',
  '  new <建课 JSON 路径>      新建课程草稿',
  '  check-draft <slug>       检查草稿',
  '  publish <slug>           发布已验证的草稿',
  '  check <slug>             检查正式课程',
  '  inbox [编号]             查看一道待答问题',
  '  reply <编号>             从标准输入写入 UTF-8 回复',
  '  export <新绝对路径> [slug]  导出离线快照',
  '优先级为 --workspace、STUDYMATE_WORKSPACE、LEARN_WORKSPACE、STUDYMATE_CONFIG、共享客户端、~/StudyMate。',
  '指定已共享的目录会继续核对版本并共用笔记。--workspace 指定独立目录时，笔记也保存在该目录。',
  '用环境变量指定独立工作区时，可另设 STUDYMATE_NOTES_HOME 作为笔记根目录。',
].join('\n');

async function confirmLabs() {
  const rl = createInterface({input: process.stdin, output: process.stdout});
  try {
    const answer = await rl.question('实验会以你的用户权限运行本机脚本。确认已审核并信任任务、脚本及输入？[y/N] ');
    if (answer.trim().toLowerCase() !== 'y') throw Error('已取消实验模式。');
  } finally {
    rl.close();
  }
  (await import('./lab-shell.mjs')).prepareLabShell();
}

async function main(argv) {
  if (Number(process.versions.node.split('.')[0]) < 24) throw Error('StudyMate requires Node.js 24 or later.');
  let custom;
  if (argv[0] === '--workspace') {
    argv.shift();
    custom = argv.shift();
    if (!custom) throw Error('--workspace 需要本机绝对路径');
  }
  const [action = 'status', name, more] = argv;
  if (['--help', '-h', 'help'].includes(action)) return console.log(help);
  const arity = new Map([
    ['init', [0, 0]], ['doctor', [0, 0]], ['status', [0, 0]], ['reader', [0, 1]],
    ['new', [1, 1]], ['check-draft', [1, 1]], ['publish', [1, 1]], ['check', [1, 1]],
    ['inbox', [0, 1]], ['reply', [1, 1]], ['export', [1, 2]],
  ]);
  const range = arity.get(action);
  const count = Math.max(0, argv.length - 1);
  if (!range || count < range[0] || count > range[1] || argv.slice(1).includes('--workspace')) {
    throw Error('命令或参数不正确。请将 --workspace 放在命令之前。可用 --help 查看用法。');
  }
  if (action === 'reader') {
    if (name !== undefined && name !== '--labs') throw Error('阅读器只接受 --labs 选项。');
    if (!process.stdout.isTTY || (name && !process.stdin.isTTY)) {
      throw Error('请在本机终端启动阅读器，避免把登录链接写进日志。');
    }
  }

  const {resolve, summary, serve, json} = await import('./runtime.mjs');
  const {pending, getQuestion, reply} = await import('./inbox.mjs');
  const c = resolve(custom, {initialize: action === 'init'});
  switch (action) {
    case 'init':
    case 'status':
    case 'doctor': {
      const s = await summary(c);
      output({...s, questions: pending(c.workspace).length});
      if (s.unreadable.length) process.exitCode = 1;
      break;
    }
    case 'new': {
      const {init} = await import('./author.mjs');
      output(init(c, json(name)));
      break;
    }
    case 'check':
    case 'check-draft': {
      const {check, subjectPath} = await import('./author.mjs');
      const draft = action === 'check-draft';
      const report = check(subjectPath(c, name, draft), {fresh: draft});
      output(report);
      if (report.issues.length) process.exitCode = 1;
      break;
    }
    case 'publish': {
      const {publish} = await import('./author.mjs');
      output(publish(c, name));
      break;
    }
    case 'inbox':
      output(getQuestion(c.workspace, name));
      break;
    case 'reply':
      output(reply(c.workspace, name, fs.readFileSync(0, 'utf8').replace(/^\uFEFF/, '')));
      break;
    case 'reader': {
      const labs = name === '--labs';
      if (labs) await confirmLabs();
      const session = await serve(c, labs);
      console.log('StudyMate · ' + (labs ? '实验已开启，仅运行已审核任务' : '阅读和作答模式') +
        '\n在本机浏览器打开下方一次性链接。Ctrl+C 结束服务。\n' + session.url);
      break;
    }
    case 'export': {
      if (!name || !path.isAbsolute(name) || fs.existsSync(name)) throw Error('导出需指定全新的绝对路径');
      const {exportCommand} = await import('./lib/export/cli.ts');
      process.exitCode = await exportCommand({workspace: c.workspace, out: name, subjects: more ? [more] : undefined, json: true});
      break;
    }
  }
}

try { await main(process.argv.slice(2)); }
catch (error) { console.error(error.message); process.exitCode = 1; }
