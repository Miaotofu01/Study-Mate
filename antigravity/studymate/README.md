# StudyMate · Antigravity 插件

StudyMate 的 Google Antigravity 原生插件包：一套多智能体学习工作流，外加一个运行在
Antigravity 侧栏里的交互式学习面板。

包含：
- 5 个专属子代理（位于 `agents/`）：资料收集、采图、课程设计、课件讲解、出题与评估
- 12 份学习技能与规范协议（位于 `skills/`）
- 工作区数据骨架（位于 `templates/`）与题型、大纲等 JSON Schema（位于 `schemas/`）
- 意图触发规则（位于 `rules/`）
- **原生交互面板**（`sidecars/reader/`）：`sidecar://studymate/reader/` 打开的侧栏阅读端——
  在面板里读课件、作答（判分写回 `attempts/`）、划选标注（`annotations/`）、跑实验、
  记无界笔记，并一键把当前段落发送给 Antigravity 当前对话。
  面板后端直接复用仓库的 `lib/` 数据层（`sidecars/reader/engine/lib/` 是构建期拷贝），
  所以它读写的就是同一份学习工作区，不存在第二套数据格式。

离线补充：`npx -y @yunmiao/studymate@latest export` 可以把当前学习工作区导出成一份自包含的
静态页面（`file://` 直接打开），适合没有 Antigravity 的机器或想存档的场合。
