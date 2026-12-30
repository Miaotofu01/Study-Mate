# ROS 2 Humble 实战 · 从编码器到轮速

建议已有 Python 函数基础，四课共约 60 分钟。用虚拟编码器产生可重复的输入，节点、发布、订阅、回调和 QoS 检查都在 ROS 2 Humble 中运行。

## 开始

此示例按需生成，不随插件自动安装。只想试读时，在本目录运行 `node prepare.mjs "<插件本体目录>"`，用输出的临时工作区路径启动 `--workspace <绝对路径> reader`。已创建这门课时，可在 Codex 新对话选择 StudyMate 技能，输入下面这段话。

> 带我学习「ROS 2 Humble 实战 · 从编码器到轮速」。读取我的真实断点。先让我预测，再讲解和出题。等我提交后按证据批改，错题换情境复测，实验通过且我能解释结果后再记录掌握。

[阅读器与已审查实验的启动方法](../../USAGE.md) · Windows 安装目录里有 StudyMate.cmd 和 StudyMate-Labs.cmd。

双击后在浏览器打开终端给出的一次性地址。三个客户端选中同一工作区后可共用这门课。切换时先保存，然后在另一端刷新。已有对话中若看不到技能，开新对话搜索 StudyMate。

| 课次 | 任务 | 验收方式 |
| --- | --- | --- |
| 1 | 核对命名空间、话题、消息类型和回调 | 2 道选择题和 1 道排错题 |
| 2 | 计算有方向的轮速 | 1 道选择题，1 个 Python 实验 |
| 3 | 判断发布与订阅的可靠性要求 | 2 道选择题和 1 道排错题 |
| 4 | 修复订阅端，保留错误端作对照 | 1 个 QoS 配置实验 |

共 9 题，包含两道实验交付题。选择题由页面判分，开放题可展开标准自评，也可发给 Codex 逐项讲评。实验自动检查程序与数据，教练还要检查你的解释。两个关联节点同时处于「学习中」时，工作台默认显示顺序靠前的一课。可在对话说「继续第 2 课的实验」直接指定节点。

## 做实验

1. 在所选工作区打开 `.learning/subjects/ros2-encoder`，进入对应的 lab 子目录。仔细读任务单和断言。请只编辑下表文件，按 UTF-8 保存。
2. 用带实验的入口进入交付物题，记录预测，点「跑一次」。也可以在任务目录内用 Git Bash 执行 `sh check.sh`。直接从终端执行时要把结果交给教练，终端不会自动保存页面作答。
3. 将你的推理、预期和观测交给教练。请把「能运行」和「能解释」分开检查。

| 文件 | 可改内容 |
| --- | --- |
| `lab/0002-speed/作答/speed.py` | 函数的单个 return 算式。只支持给定形参、括号和四则运算。探针解释表达式，不执行任意 Python。 |
| `lab/0004-repair/作答/qos.json` | 订阅可靠性字段，其他条件保持不变。 |

依赖本机 Git for Windows、WSL Ubuntu-22.04 和 /opt/ros/humble 下的 rclpy、std_msgs。实验脚本不改变全局环境。每次分配独立随机域和命名空间，限制本机回环，按约定间隔计算。没有真实底盘和物理计时，没有硬件测试结论。

## 教学示例和预期结果

下文包含模拟回答、讲评和参考结果，做题前可先跳过。

### 从错答到纠正

学生说「topic list 能看到名字，应该已经连上了。我把订阅深度调到 50 试试。」按两项排查动作的标准得 0 / 2。这个回答没有验证两端的实际名字和类型，也缺少能判断是哪类故障的观察。

教练先提示把两个相对名展开，再反问「右侧改订阅 /left/ticks，但类型用 String，能收到 Int32 吗？」学生补充了绝对名、异型反例、QoS 检查和回调计数，复评 2 / 2。另一道 QoS 诊断从 0 / 3 到 3 / 3，补交说明了发布者提供与订阅者请求的关系，区分了深度与可靠性，并给出单变量对照。评分只属于本次模拟场景。

### 实验与续学

- 首次把前后值相减的顺序写反，第一段测出 −0.25 m/s。修正后四段为 0.25、0、−0.10、0.55 m/s，加上两组变参数用例，6 / 6 通过。第一帧只建基线。
- 发布端为 best_effort 时，可靠订阅报告不兼容。保持原订阅作负对照，修复后实验组收 5 条，对照组 0 条。一次收齐不意味着永不丢包。
- 先选 A、再改选 B，三个客户端的读写模块应读到两次作答，原题库保持不变。模拟验收第一个实验后，三端应从第三课恢复。完成第二个实验并记录学习证据后，应看到四课已学完和两条验收记录。

### 维护与复测

在本目录使用 Node 24。将 `$plugin` 设为插件本体目录的绝对路径。下面的命令只操作临时课程，请先审查实验脚本。`start.mjs` 和 `grade.mjs` 还需本机已安装同版 DSH 和 Antigravity。`verify.mjs` 可以单独运行，实验需要 ROS 2 Humble。

```powershell
$env:SM_GIT = (Get-Command git.exe).Source
node.exe start.mjs $plugin
# 仅使用上一步打印的 TEST ONLY 目录名
node.exe grade.mjs $plugin "../../.tmp/<目录名>"
node.exe verify.mjs $plugin
```

前两步在临时工作区模拟答题和批改。第三步检查空白作答和参考解。

如需把示例发布到自己的学习库，先用 `doctor` 核对目标。以下可选命令会新增正式科目，需同版 DSH 和 Antigravity。将两个目录名分别换成 start 输出的 TEST ONLY 和 verify 输出的 CANDIDATE。目标已存在时会停止，模拟成绩不会写入正式库。

```powershell
node.exe release.mjs $plugin "<TEST-ONLY目录名>" "<CANDIDATE目录名>" --publish-ros2-encoder --workspace "<工作区绝对路径>"
```

### 课程依据

- [ROS 2 Humble 的话题与端点检查](https://github.com/ros2/ros2_documentation/blob/humble/source/Tutorials/Beginner-CLI-Tools/Understanding-ROS2-Topics/Understanding-ROS2-Topics.rst)
- [Python 发布者与订阅者](https://github.com/ros2/ros2_documentation/blob/humble/source/Tutorials/Beginner-Client-Libraries/Writing-A-Simple-Py-Publisher-And-Subscriber.rst)
- [QoS 服务策略与兼容表](https://github.com/ros2/ros2_documentation/blob/humble/source/Concepts/Intermediate/About-Quality-of-Service-Settings.rst)
