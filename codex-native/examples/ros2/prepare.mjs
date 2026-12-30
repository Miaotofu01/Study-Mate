import {course,lessons} from './course.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
const here=path.dirname(fileURLToPath(import.meta.url));
export const pkg=fs.realpathSync(process.argv[2]);
export const load=file=>import(pathToFileURL(path.join(pkg,file)).href);
export const {resolve,summary,serve,read}=await load('runtime.mjs');
export const slug=course.slug;
export const tmp=path.resolve(here,'../../.tmp');
export function makeWorkspace(){
  fs.mkdirSync(tmp,{recursive:true});
  const ws=fs.mkdtempSync(path.join(tmp,'ros-'));
  fs.mkdirSync(path.join(ws,'.learning/subjects'),{recursive:true});
  return ws;
}
const put=(p,s)=>{fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,s.trim()+'\n',{flag:'wx'});};
export function prepare(ws){
  const c=resolve(ws),folder=path.join(c.workspace,'.learning/codex-drafts');
  const cli=(...args)=>execFileSync(process.execPath,['--disable-warning=ExperimentalWarning',path.join(pkg,'cli.mjs'),...(ws?['--workspace',ws]:[]),...args],{encoding:'utf8',windowsHide:true});
  const input=path.join(tmp,'ros-input-'+Date.now()+'.json');
  put(input,JSON.stringify(course,null,2));
  const detail=JSON.parse(cli('new',input));
  assert.equal(detail.draft,path.join(folder,slug));
  const out=(name,s)=>put(path.join(detail.draft,name),s.replace(/\r\n/g,'\n'));
  const template=s=>read(path.join(pkg,'templates/lab',s));
  const local=s=>read(path.join(here,s));
  out('lab/README.md','## 运行条件\n\nWindows 需 Git for Windows 和 WSL 的 Ubuntu-22.04，内有 ROS 2 Humble、rclpy 和 std_msgs。请审查实验后从实验入口运行。也可在对应任务目录执行 sh check.sh。探针只读作答，运行两个独立节点，使用随机域、本机回环和唯一话题前缀。首启 WSL 可能耗时，请等本次任务结束。');
  for(const name of ['干净态.sh','作答态.sh','自检.sh'])out('lab/'+name,template(name));
  for(const [i,n] of lessons.entries()){
    const stem=detail.lessons[i];
    out('lessons/'+stem+'.md','---\ntitle: '+n.title+'\ngoal: '+n.objective+'\n---\n\n'+n.text);
    out('lessons/'+stem+'.quiz.json',JSON.stringify(n.pool,null,2));
    if(n.kind!=='实验')continue;
    const isSpeed=n.id==='speed',file=isSpeed?'speed.py':'qos.json';
    const dir='lab/'+stem+'/',ref='lab/solutions/'+stem+'/';
    out(dir+'check.sh',template('0000-示例/check.sh'));
    out(dir+'任务单.md','# '+n.title+'\n\n只修改 作答/'+file+'，不要修改探针、断言和题库。\n\n'+(isSpeed?
      '保留函数名和参数，只写一行 return 算式，允许形参、括号及加减乘除。dt 为正，单位秒。先预测 120、145、145、135、190 的四段速度，再比较回调实测和两组新参数。':
      '仅填写 reliability，取值 reliable 或 best_effort，depth 固定为 5。先用可靠请求建立故障，再调整订阅端。记录兼容性、两组收包与代价。')+
      '\n\n保存后从本题运行一次，或在任务目录用 Git Bash 执行 sh check.sh。PASS 和退出码 0 表示自动检查通过，还要向教练解释。ANSWER_INVALID 或 FAIL 为需要修正的作答。Python 异常、超时或环境不完整时先排障。不要连接真机。');
    out(dir+'探针/probe.py',local('probe.py'));
    out(dir+'断言.sh',local('assert.sh').replace('STAGE_NAME',n.id).replace('ANSWER_FILE',file));
    const sig='def speed(previous, current, dt, meters_per_tick):\n    return ';
    out(dir+'作答/'+file,isSpeed?sig+'...':'{"reliability":"TODO","depth":5}');
    out(ref+'作答/'+file,isSpeed?sig+'(current - previous) * meters_per_tick / dt':'{"reliability":"best_effort","depth":5}');
    out(ref+'参考解说明.md',isSpeed?'累计差乘米每脉冲得到米，再除以秒。四段分别是 0.25、0、−0.10、0.55 m/s。第一帧只能建立比较基线。':'固定发布端只能提供尽力而为。相同等级的请求可以匹配，可靠请求不能匹配。五次成功不能证明后续零丢包。');
  }
  const report=JSON.parse(cli('check-draft',slug));assert.deepEqual(report.issues,[]);
  console.log('checked',report.nodes,report.lessons,report.questions,report.labs,report.notes.slice(0,4));
  return {c,dir:detail.draft,cli,publish:()=>JSON.parse(cli('publish',slug)).published};
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const ws=makeWorkspace();console.log(ws);const fresh=prepare(ws);
  console.log(fresh.publish());console.log(fresh.cli('check',slug));
}
