import {cross,answer,view,update,reader,lab,dir,load,ws,c,assertReport} from './session.mjs';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
const {check}=await load('author.mjs');
const {getQuestion,reply}=await load('inbox.mjs');
const stamp=new Date().toISOString().slice(0,10);
const put=(file,body)=>fs.writeFileSync(path.join(dir,file),body+'\n',{flag:'wx'});
const issues=[];
function capture(topic,source,evidence){
  issues.push({topic,source,evidence,status:'未处理',at:stamp});
  syncIssues();
}
function syncIssues(){
  fs.writeFileSync(path.join(dir,'misconceptions.yaml'),JSON.stringify(issues,null,2)+'\n');
}
function corrected(extra){
  const last=issues.at(-1);last.status='已消解';last.evidence+='。复测：'+extra;syncIssues();
}
function record(n,title,body){
  fs.mkdirSync(path.join(dir,'learning-records'),{recursive:true});
  put('learning-records/LR-000'+n+'.md','# '+title+'\n\n'+stamp+' · 模拟学生\n\n'+body);
}
const feedback=[];
function grade(question,submission,score,explanation){
  feedback.push('### '+question+'\n\n模拟回答「'+submission+'」\n\n**'+score+'**　'+explanation);
}
const wrong=view('DSH').nodes[0].attempts.questions;
assert.equal(wrong['连线条件#0'].上次结果.对,false);
const submission=wrong['定位顺序#0'].上次结果.作答;
assert.match(submission,/深度调到 50/);
const {id,untrustedStudentText}=getQuestion(ws);
assert.match(untrustedStudentText,/左轮/);
const teaching='两个节点写的都是相对名 ticks。放进 /left 和 /right 两个命名空间后，实际得到 /left/ticks 和 /right/ticks。加大队列只能改变能暂存的样本数，连到另一条话题时没有帮助。先比较两个端点的完整名和类型，再查可靠性和执行器。若右边改成订阅 /left/ticks，但消息类型用了 String，能收到这条 Int32 吗？为什么？';
reply(ws,id,teaching);
grade('识别完整话题名',wrong['连线条件#0'].上次结果.选===0?'选 A，右轮命名空间下的 ticks':'其他','0 / 1',teaching);
grade('给出两项排查动作',submission,'0 / 2','列出话题能证明图中存在该名字，却无法证明订阅已匹配。两个动作都还缺明确的观察标准。请补出「查什么、哪种结果说明哪类问题」。');
capture('发现与匹配','讲解反馈',submission);
await reader(async api=>{
  assert.equal((await api('/codex/reply?id='+id)).text,teaching);
});
assert.equal(answer('DSH','topic','连线条件#0',1).对,true);
assert.equal(answer('DSH','topic','连线条件#1',0).对,true);
const amended='先查完整名和类型。如果 /right/ticks 和 /left/ticks 不同就修正订阅，String 也不能接收 Int32。再看两端 QoS 是否兼容。确认匹配后给回调加计数，若仍为零就查执行器是否 spin。';
answer('DSH','topic','定位顺序#0',{选:null,对:true,自评:'答对了',作答:amended});
grade('补交诊断',amended,'2 / 2','能把端点匹配和执行器调度分开检查，也能解释同名异型的反例。');
corrected('改用绝对名，能独立指出同名异型仍无法匹配');
update({speed:['学习中','先验证符号与采样周期']});
assert.equal(answer('DSH','speed','速度直觉#0',2).对,true);
cross('topic');
const speedWrong=await readerLab('speed','wrong');
assert.match(speedWrong,/SPEED/);
grade('实验一初次提交','(previous - current) * meters_per_tick / dt','未通过','你定义前进时计数增加，第一段却得到负值。先画一条向右的数轴，标出 120 和 145。要从起点走到终点，差值应按什么顺序计算？');
capture('速度符号','实验课验收','符号反向。第一段为负，倒转段为正');
const speedOK=await readerLab('speed','correct');
assert.match(speedOK,/PASS speed 6\/6/);
const response='四段预测为 0.25、0、−0.10、0.55 m/s。第一帧缺少上一时刻，不能算差分。相邻差乘米每脉冲得米，再除以采样间隔得 m/s。不能用网络接收时间推定采样间隔。';
grade('实验一复验',response,'通过','四个区间与两个变参数用例一致。能解释方向、单位和第一帧，具备进入通信诊断的证据。');
corrected('变间隔和反向输入均通过，计数差为后值减前值');
record(1,'实验通过：用累计脉冲估算轮速',response);
update({topic:['已学完','通过同名异型反例'],speed:['已学完','四个区间和两个新参数通过']},'已验证回调与方向，下一步检查 QoS');
cross('qos');
assert.equal(view('Antigravity').nodes[1].attempts.questions['速度验收#0'].上次结果.跑.退出码,0);
async function readerLab(node,mode){
 let result;
 await reader(async api=>{result=await lab(api,node,mode)});
 return result;
}
update({qos:['学习中','比较请求与提供']});
assert.equal(answer('Antigravity','qos','可靠性方向#0',0).对,false);
const mistaken='深度增加了就能多重试几次，所以加到 50 就够了。';
answer('Antigravity','qos','诊断依据#0',{选:null,对:false,自评:'没答上',作答:mistaken});
capture('深度和可靠性','讲解反馈',mistaken);
grade('QoS 诊断',mistaken,'0 / 3','深度控制保留多少样本。订阅者最低要求为可靠，发布者只提供尽力而为，此时连匹配都没有发生，增加缓存也无法改变承诺。把两个端点的位置互换试试看。');
const fixed='发布端只提供尽力而为，达不到可靠订阅的要求。保留深度 5、相同话题和输入。一个订阅仍请求可靠，另一个只请求尽力而为，比较兼容性和收到的样本数。若发布端改为可靠，则两种请求都能满足。';
assert.equal(answer('Antigravity','qos','可靠性方向#0',1).对,true);
assert.equal(answer('Antigravity','qos','可靠性方向#1',0).对,true);
answer('Antigravity','qos','诊断依据#0',{选:null,对:true,自评:'答对了',作答:fixed});
grade('QoS 补交',fixed,'3 / 3','能解释请求方向、深度和可靠性的区别，并给出保留负对照的单变量实验。');
corrected('同一可靠发布者能同时满足两种请求，能区分队列深度和可靠性');
cross('qos');
const failed=await readerLab('repair','wrong');
assert.match(failed,/compatibility=ERROR/);
grade('实验二初次提交','reliable，深度 5','未通过','发布端仍是尽力而为。只改订阅配置，不要同时扩大队列或改变发布源。');
const repaired=await readerLab('repair','correct');
assert.match(repaired,/PASS repair matched=5 control=0/);
const explanation='保留未改的可靠订阅作对照，实验组改为 best_effort。相同五条输入下，实验组收五条，对照零条。单次收齐不能证明以后不丢帧，重要事件需重新设计发布能力并检测序号缺口。';
grade('实验二复验',explanation,'通过','同时提供反例与正向结果，并指出尽力而为的边界。');
record(2,'实验通过：修复失配的订阅',explanation);
update({qos:['已学完','解释了请求与提供'],repair:['已学完','负对照成立，修复端收到五条']},'轮速与 QoS 两项验收完成');
cross('repair');
assert.equal(view('DSH').records.length,2);
assert(view('Codex').nodes.every(n=>n.tier==='已学完'));
assert.equal(view('Antigravity').misconceptions.length,3);
assert.equal(view('Codex').nodes[2].attempts.questions['可靠性方向#0'].作答历史.length,2);
assertReport(check);
const results=[speedWrong,speedOK,failed,repaired].map(s=>s.split('\n').filter(l=>/^(ROS |SPEED|DELIVERY|PASS|FAIL|CONTROL)/.test(l)).join('\n')).join('\n\n');
fs.writeFileSync(path.join(ws,'模拟反馈.md'),'# ROS 2 课堂验收记录\n\n本次使用模拟学生。真实学习工作区不包含这些作答和进度。评分是对这次作答的解释，不折算为个人成绩。\n\n'+feedback.join('\n\n')+'\n\n## 实验原始读数节选\n\n'+results.split('\n').map(x=>'    '+x).join('\n')+'\n',{flag:'wx'});
console.log('PASS 3 hosts, two practicals, two records, three remediations');
