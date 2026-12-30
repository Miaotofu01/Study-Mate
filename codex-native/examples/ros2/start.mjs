import {cross,answer,view,update,reader,lab} from './session.mjs';
import assert from 'node:assert/strict';
cross('topic');
update({topic:['学习中','模拟学生正在辨认命名空间']});
assert.equal(answer('Codex','topic','连线条件#0',0).对,false);
answer('Codex','topic','定位顺序#0',{选:null,对:false,自评:'答了一半',作答:'topic list 能看到名字，应该已经连上了。我把订阅深度调到 50 试试。'});
cross('topic');
console.log('DSH sees',view('DSH').nodes[0].attempts.questions['定位顺序#0'].上次结果.作答);
await reader(async api=>{
  console.log('question',await api('/codex/question',{prompt:'[模拟学生] 两个节点都写 ticks，为什么左轮发布了，右边回调却不打印？改队列深度有用吗？'}));
  await lab(api,'speed','blank');
});
