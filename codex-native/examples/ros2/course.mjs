const slug='ros2-encoder';
const objective=(q,opts,ans,why)=>({kind:'客观题',q,opts,ans,why});
const open=(q,answer,criteria)=>({kind:'开放题',q,answer,criteria});
const deliver=(q,file,criteria)=>({kind:'交付物',q,交付物:file,证据:'sh check.sh',criteria});
const quiz=(name,layer='理解')=>'::: quiz '+layer+' 锚点：'+name+'\n:::';
const code=(s,lang='python')=>'\x60\x60\x60'+lang+'\n'+s+'\n\x60\x60\x60';
const lessons=[
{ id:'topic', title:'看见话题，为什么收不到计数', kind:'概念', objective:'根据完整话题名、消息类型和回调判断数据能否到达',text:`## 先预测

左右轮各有一个名叫 ticks 的计数源。如果它们传来的都是整数，右轮节点会不会把左轮的数也算进去？先把你认为能决定连接的条件写下来。

## 跟着一条消息走

假设两个节点都在 /left 命名空间。发布者把一个累计计数装进 Int32 消息，发给相对话题 ticks。订阅者将每条到达的消息交给回调。以下片段假设节点已经创建、rclpy 已初始化。真实实验会同时让两个节点的执行器处理事件。

${code(`from std_msgs.msg import Int32
pub = encoder.create_publisher(Int32, "ticks", 5)
sub = monitor.create_subscription(
    Int32, "ticks", lambda msg: print(msg.data), 5)
# 等待端点匹配后发一次
pub.publish(Int32(data=120))`)}

读代码时先找完整名字。/left 中的 ticks 解析为 /left/ticks，/right 中的 ticks 解析为 /right/ticks。以斜杠开头的绝对名称则不再拼接节点的命名空间。这里假定没有重映射。

第二步核对类型。Python 的 Int32 对应图中的 std_msgs/msg/Int32。回调拿到消息对象，msg.data 才是整数。两个节点的名字可以不同。类型相同也不能让两条不同的话题自动连起来。

${quiz('连线条件')}

## 从发现到执行

在实验环境里先看 ros2 topic list -t，再查 ros2 topic info --verbose /left/ticks。图里出现两个端点只说明发现了它们。还要检查实际名称、类型、QoS 以及执行器是否在处理回调。最后一个参数 5 在这里指定保留最近样本的队列深度，不决定每秒发多少次。

${quiz('定位顺序','排错')}

下一课把收到的累计值变成带方向的速度。先想一想，只收到第一条 120 时，能不能知道车轮正往哪边转？`,
pool:{连线条件:[
objective('发布者在 /left 发布相对话题 ticks，类型 Int32。以下哪项能接收？假定同域、无重映射、QoS 兼容且执行器在运行。',['/right 中订阅相对名 ticks，类型 Int32','/right 中订阅绝对名 /left/ticks，类型 Int32','/left 中订阅相对名 ticks，类型 String'],1,'绝对名称指向同一条话题且消息类型一致。相对名受命名空间影响，String 与 Int32 也不能互换。'),
objective('回调参数 msg 是 Int32 消息。要把累计计数传给整型计算函数，应取哪个值？',['msg.data','订阅深度 5','节点名称'],0,'data 字段保存本次计数。深度约束队列，节点名标识程序。')],
定位顺序:[open('图中能见到 /left/ticks，回调没有打印。给出两项可检验的排查动作，说明每一步能排除什么。','用 topic info --verbose 看完整名对应的两端和类型，再比较 QoS。若端点匹配，检查 spin 是否持续工作，并在回调入口计数。','至少两项独立动作，每项都要有预期观察和对应的故障解释。仅说重启不给分。')]}},
{ id:'speed',title:'实验一，用累计脉冲估算轮速',kind:'实验',objective:'从五条 ROS 消息计算四段带符号的速度并检查单位',text:`## 先做一段手算

编码器按 0.2 s 的间隔采样，每个脉冲对应轮缘前进 0.002 m。已知两次累计值为 100、130，哪一个量代表这 0.2 s 内的运动？

第一步取后值减前值，得到 30 个脉冲。乘以每个脉冲的位移得到 0.060 m。除以 0.2 s 得 0.30 m/s。这是该区间的平均线速度。单个累计值没有时间差，第一条只建基线。

${quiz('速度直觉')}

## 实验条件

发布节点顺序发出 120、145、145、135、190。订阅回调根据相邻两帧计算速度。先写四个预期值，再打开任务单。数据中有一次停车和一次倒转。把结果取绝对值会丢失方向。

实验用事先约定的采样间隔。为了可重复，探针不按墙钟等待 0.2 s。真实通信测试和模拟采样时间分开处理。真实编码器还需检查计数回绕、时间戳、丢帧与机械打滑，本题假定它们都不存在。

${code('def speed(previous, current, dt, meters_per_tick):\n    return ...')}

编辑作答目录里的 speed.py，只替换 return 后面的表达式。先手算，再运行一次。结果里有收到的原始计数和四段速度。若符号相反，回到你定义的正方向。若倍数不对，列出每一步剩余的单位。

${quiz('速度验收','应用')}

提交时解释为什么相邻计数相同对应停车，以及为什么用接收端墙钟替代约定的采样间隔会带入误差。`,
pool:{速度直觉:[objective('采样间隔 0.1 s，每个脉冲 0.002 m。计数从 60 到 55，平均线速度是多少？',['0.10 m/s','−0.01 m/s','−0.10 m/s'],2,'位移为 −5 × 0.002 m，除以 0.1 s 得 −0.10 m/s。负号表示相对规定正方向的倒转。')],
速度验收:[deliver('补全回调使用的计算函数，让正转、停车、倒转和变采样间隔的测试都通过。说明第一帧为什么不输出。','作答/speed.py 和四段速度的预测','收到五条 Int32，四个相邻区间及两组变参数测试全部通过，并能说明符号、基线和时间单位。')]}},
{ id:'qos',title:'发现了端点，为什么没有回调',kind:'概念',objective:'区分端点发现和匹配，按提供与请求判断可靠性兼容性',text:`## 先做故障预测

编码器改为尽力而为发送，仪表盘仍要求可靠传输。完整话题名和类型都对，两边也都能看到端点。你会先调大队列，还是先查两个端点的可靠性？

## 把承诺和要求放到两列

发布者提供一个服务等级，订阅者提出最低要求。只考察可靠性，其他策略兼容时，发布者的承诺至少要达到订阅者要求。可靠发布能满足两种请求，尽力而为发布只能满足尽力而为请求。允许丢失和实际发生丢失是两个问题。

${code('发布端提供          订阅端请求          兼容\nbest_effort         best_effort         是\nbest_effort         reliable            否\nreliable            best_effort         是\nreliable            reliable            是','text')}

${quiz('可靠性方向')}

## 把假设变成可以推翻的检查

设两个端点同名同类型。先通过 ros2 topic info --verbose 核对每端的可靠性，再看发布端实际匹配数。仅看到图里有订阅者，无法证明 DDS 已建立可传输的连接。只改变订阅端可靠性，固定话题、类型、深度和输入。如果修复端收到五条，原错误端同时一条也没收到，就有了对照证据。

${quiz('诊断依据','排错')}

思考一个边界条件。若连接已经兼容但执行器阻塞，调低可靠性是否能解决问题？试着用回调入口计数和耗时区分两种故障。`,
pool:{可靠性方向:[objective('只有可靠性不同，其他策略均兼容。哪一组不能匹配？选项按发布者、订阅者排列。',['可靠、尽力而为','尽力而为、可靠','尽力而为、尽力而为'],1,'订阅者要可靠交付，尽力而为的发布端无法承诺这一点。反方向可以匹配。'),
objective('发布者提供可靠传输，订阅端请求尽力而为。队列深度分别为 5 和 10。能否仅据此断定二者不兼容？',['不能，可靠性满足要求，深度不同并不直接阻止匹配','能，所有 QoS 数值必须相等','能，可靠发布只能给可靠订阅'],0,'队列深度影响缓存，可靠性按提供和请求比较。实际接收还取决于其他策略和执行器。')],
诊断依据:[open('有人说把订阅深度从 5 调到 50，尽力而为的发布者就能满足可靠订阅。指出问题，给出只改一个变量的对照实验。','深度改变历史队列长度，不能提升发布端的可靠性承诺。固定发布端、类型、名称与深度，只将实验组订阅改成尽力而为，保留原订阅作对照，分别统计匹配和收包。','说清提供与请求、区分深度和可靠性、给出单变量对照和可观测证据，每项一分。')]}},
{ id:'repair',title:'实验二，修复失配的订阅',kind:'实验',objective:'在不改发布端的条件下恢复接收，并用负对照解释结果',text:`## 现场约束

传感器只提供 best_effort，消息类型是 Int32，深度固定为 5。只有订阅端可靠性可以调整。下面的配置能通过吗？先写下预测和原因。

${code('{"reliability":"reliable","depth":5}','json')}

## 如何读证据

实验会建立两个订阅者。对照组始终要求可靠传输，实验组读取你的配置。探针会先确认图中发现了对照组，再检查它的兼容性。收到消息的实验组与接收为零的对照组必须使用同一批输入。只观察一次超时不足以证明不兼容。

${code(`profile = QoSProfile(depth=5, reliability=policy)
sub = monitor.create_subscription(Int32, "ticks", callback, profile)`)}

先写入故障配置并保存输出，再只改一个设置重新运行。观察 CONTROL、DELIVERY 和 PASS 三行。中间件报告负对照不兼容是预期现象。若显示模块缺失或节点发现超时，先检查环境，暂缓判分。

${quiz('订阅修复','应用')}

## 交付复盘

用三句话说明原故障、修复证据和方案代价。如果每个脉冲事件都必须完整到达，不能靠调低订阅要求来保证完整性。你会要求上游改变什么，又会怎样检测帧序号缺口？`,
pool:{订阅修复:[deliver('保持发布端不变，修复监视器的 QoS。给出改动前的原因、修复后的对照结果和仍然存在的限制。','作答/qos.json 与两次实验的观察','保持 depth 为 5。修复端收到全部五条测试消息，负对照收到零条。说明单次成功不能保证以后无丢包。')]}}
];
const course={slug,name:'ROS 2 Humble 实战 · 从编码器到轮速',goal:'用两个本机 ROS 2 节点测量带方向的平均轮速，定位并修复 QoS 失配',project:'轮速监视器与通信故障对照实验',
nodes:lessons.map(({id,title,kind,objective},i)=>({id,title,kind,objective,prerequisites:i?[lessons[i-1].id]:[]})),
mission:'# Mission: ROS 2 轮速监视器\n\n## Why\n\n从能看见话题走到能验证数据是否正确到达。适合读过 Python 函数的学习者，四节课约 60 分钟。\n\n## Success looks like\n\n- 核对端点，区分累计计数与速度。\n- 用真实消息完成六个速度检查，解释采样假设。\n- 固定发布端，修复订阅并解释一对正负对照。\n\n## Boundaries\n\n只使用 WSL 本机环回、虚拟计数和随机命名空间。不连接驱动器，不发送运动指令。',
glossary:'# ROS 2 Glossary\n\n## 待掌握\n\n**话题**：按名称传递有类型消息的通道。\n\n**执行器**：选择并执行就绪回调的组件。\n\n**累计计数**：相对参考点累计的脉冲数。\n\n**QoS**：通信端点声明的服务质量策略。\n\n**负对照**：保留预期无法传输的条件，用于排除错误解释。\n\n## 已掌握\n',
resources:'## Knowledge\n\n- [ROS 2 Humble · 话题和端点](https://docs.ros.org/en/humble/Tutorials/Beginner-CLI-Tools/Understanding-ROS2-Topics/Understanding-ROS2-Topics.html) · 服务 topic\n- [ROS 2 Humble · Python 发布与订阅](https://docs.ros.org/en/humble/Tutorials/Beginner-Client-Libraries/Writing-A-Simple-Py-Publisher-And-Subscriber.html) · 服务 speed\n- [ROS 2 Humble · QoS 兼容表](https://docs.ros.org/en/humble/Concepts/Intermediate/About-Quality-of-Service-Settings.html) · 服务 qos\n- [ROS 2 Humble · 可靠性诊断](https://docs.ros.org/en/humble/Concepts/Intermediate/About-Quality-of-Service-Settings.html#qos-compatibilities) · 服务 repair\n\n## Gaps\n\n编码器参数为本课设定。未测试真实机械系统、计数回绕和网络延迟。'};
export {course,lessons};
