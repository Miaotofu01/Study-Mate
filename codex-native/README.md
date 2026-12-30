# StudyMate · Codex 适配

在 Codex 新对话里选择 `$studymate:studymate`，即可建课、续学或讲评作答。本地阅读器提供分层练习、标注、无界笔记和划选答疑。学习目录可独立创建，也可沿用 DSH 和 Antigravity 的同版学习库。

[使用说明](USAGE.md) · [备课与验收](plugin/skills/studymate/references/author.md) · [ROS 2 编码器课程示例](examples/ros2/README.md)

## 从源码构建

在仓库根目录用 Node.js 24 和 npm 11 执行。首次安装依赖需要访问 npm，构建和成品运行无需安装其他客户端。依赖版本由仓库锁文件确定。

```sh
npm ci
npm run build:codex
```

命令输出本地插件源的路径，默认在 `codex-native/dist/<版本>`。已存在的目录会被保留。调试时可用 `npm run build:codex -- trial-01` 选择新目录。插件版本由仓库 package.json 和 build.mjs 的 Codex 修订号生成。目录名与插件版本分开，发新版时提升修订号，避免与旧缓存混用。

| 产物 | 用法 |
| --- | --- |
| `.agents/plugins/marketplace.json` 和 `plugins/studymate/` | 保留两者所在的整个插件源目录，供 Codex CLI 安装 |
| `studymate-codex.zip` | 只含 `studymate/` 插件本体，解压后可单独运行阅读器和命令行 |
| `studymate-codex.zip.sha256` 和 `files.json` | 分别核对压缩包和插件内每个文件的 SHA-256 |

首次安装时，将下方路径换成构建输出的绝对路径。在 Windows PowerShell 也可用 `codex.cmd`。

```sh
codex plugin marketplace add "<插件源绝对路径>"
codex plugin add studymate@studymate-local
codex plugin list --marketplace studymate-local
```

已有同名插件源时，先核对当前版本、来源与工作区，再通过本机插件管理更新。保留旧源以便回退。进入新对话加载新技能。卸载或回退插件时保留学习目录和笔记库，跨引擎版本需另外核对数据兼容性。

## 维护与验证

```sh
npm run test:codex
npm test
```

- 专项测试使用临时用户目录，构建两次，比较 ZIP、文件名和逐文件摘要。它在仓库外解压运行，覆盖首次初始化、共享路径、版本冲突、启动器、独立阅读器、答疑、实验权限和离线导出。课程发布会模拟复制中断及目录锁定，并验证恢复后重试。完整测试还会运行仓库原有各项检查。
- 测试需要 POSIX sh，Windows 可用 Git for Windows。若自动探测失败，将当前终端的 `SM_GIT` 设为 git.exe 的绝对路径。Windows 上 npm 10 在含特殊字符的目录中可能误判本地压缩包路径，建议使用 npm 11。若上游实验骨架提示找不到 /tmp，可在当前 PowerShell 窗口设置 `$env:TMPDIR = $env:TEMP.Replace('\','/')` 后重试。插件启动实验时会自动补齐缺失的 TMPDIR。
- 另有同版 DSH 和反重力时，可在仓库根执行 `node codex-native/test.mjs "<插件本体目录>" --with-hosts`。Windows 可追加 `--locked`。该测试加载两端的读写模块，作答、笔记和实验均使用临时课程。正式库用 `doctor` 和 `check <slug>` 只读核对。
- ROS 2 示例的课件结构随专项测试验证。需要实跑两个 ROS 2 实验时，按[课程说明](examples/ros2/README.md)准备 Humble，使用独立的 `verify.mjs`。示例不会自动写入正式工作区。

## 适配边界

- 引擎、模板、协议、React、客户端和阅读器均取自当前检出版本。保留上游许可和第三方声明。插件源码在本目录，生成物和临时课程不进入版本库。
- 阅读器后端原样打包。每个工作区使用独立工作线程，模块解析钩子仅适配上游入口的宿主依赖。构建时检查路由、脚本顺序与语法树中的答疑入口。上游接口变化会中止构建，需核对后更新适配与测试。
- 共享已有工作区时检查相应客户端版本和笔记目录。显式选择同一路径仍保留检查。切换客户端前先保存，避免同时修改同一份作答或笔记。
- 这个入口独立于现有 OpenAI ZIP，仅在显式调用构建命令时生成本地插件源。
