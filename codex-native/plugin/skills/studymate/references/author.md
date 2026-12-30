# 新建课程

在学生已确认的学习工作区下工作。先用 doctor 核对路径。将建课 JSON 放在工作区的 .learning/codex-drafts/ 中，必要时新建该目录。单独命名，不覆盖已有文件，不能包含账号信息。命令的参数都是字面路径。先在本机核对教学资料，避免把未核对的链接写成已验证。

使用 `new <建课JSON绝对路径>`。输入为 UTF-8 JSON 对象，字段如下。

- slug 用英文小写字母、数字和连字符。name 为课程名，goal 为可测目标，project 为最后要独立做出的成果。
- mission、glossary、resources 是完整 Markdown 字符串，分别按 templates/MISSION.md、GLOSSARY.md、RESOURCES.md 的结构填写。来源行末附「· 服务 节点id」，无来源时在 Gaps 说明。实验包含安全限制，工程题列器材、单位和容差。
- nodes 按先修顺序排列。每个对象有 id、title、kind、objective、prerequisites。kind 取概念、实操、实验。实验必须有先修。edges 可以按 schemas/curriculum.schema.json 显式给出，否则由先修生成。进度由命令初始化。
- 该命令只新建 .learning/codex-drafts/<slug>。目录存在时先查看内容并继续准备，禁止覆盖。按返回的序号填首课。需要多节课时依次写完再验。

## 课件与题库

`lessons/0001-<节点id>.md` 首部只写 title、goal，title 与大纲逐字相同。正文用二三级标题、段落、代码和公式。每个知识点配一个可检验的例子。每一个题位单独占行并闭合。示意片段如下。

```markdown
---
title: 数据采样
goal: 能由采样周期求采样频率，并说明单位
---

## 先估算

每隔 2 ms 采一次样，一秒内会记录多少次？先把毫秒换成秒，再取倒数。

::: quiz 理解 锚点：周期换频率
:::
```

同名 .quiz.json 采用锚点到题目数组的映射。

```json
{"周期换频率":[{"kind":"客观题","q":"若改为每隔 4 ms 采样，采样频率是多少？","opts":["250 Hz","400 Hz","4 kHz"],"ans":0,"why":"4 ms 等于 0.004 s，倒数是 250 Hz。"}]}
```

按需选用理解、改造、排错、应用层。开放题写 answer 和 criteria，预测验证题写「预测」和「比对」，交付物题写「交付物」及「证据」。遵循 schemas/question.schema.json。示例只演示格式，真实课程要结合学生目标重新出题。

## 实验

按 templates/lab/ 的骨架生成 lab/NNNN-主题/ 与 lab/solutions/NNNN-主题/。序号与课程一致。保留 check.sh、干净态.sh、作答态.sh、自检.sh 协议。任务单说明要交什么、允许改什么、如何验证。把待填作答、探针和断言分开，参考解只在 solutions 下，题库交付物的证据为 sh check.sh。优先纯本机、确定性、无外设的测试。学生没有授权时，不烧录、不联网、不操作真实设备。

检查每一条命令和文件再运行。用隔离副本执行空白作答、参考解、故意错误的解，断言应能区分三者。Windows 用 Git 自带 sh，在实验目录执行经过审核的 check.sh 并把测试用的参考解目录作为第二参数。记录退出码、实际输出、误差和未测试的硬件环节。严禁把参考解覆盖到学生作答中。

## 交付

先 `check-draft <slug>`。解决所有 issues，核对 notes，复核来源、答案和可操作性。学生要求建课且验收通过后用 `publish <slug>` 发布新科目。Windows 锁定草稿时，工具会复制到独立暂存目录，复核后整体提交。若失败，核对磁盘空间和目录占用，确认没有同名正式课程后从原草稿重试。看到 retainedDraft 时后续只维护 subjects 下的正式课程。对已存在科目，禁止用 publish 取代。仅新增同一节点缺少的文件，已有课件先说明修改影响，保留锚点、题号和学生数据，先处理冲突。用 `check <slug>` 和 `status` 完成交付。校验器检查结构与引用，教学正确性须独立复核。
