# StudyMate · Codex

在 Codex 新对话的技能菜单选择 StudyMate，完整名称为 `$studymate:studymate`。直接描述目标和已有基础，例如「我会 Python，每周有三小时。用四节课带我从编码器读数算出轮速，先让我试着解第一题。」普通代码请求不会建课。

## 第一次使用

运行需要 Node.js 24 或更新版本。成品自带教学资料、阅读器和引擎，不需要 npm 安装、DSH、反重力或模型密钥。下表中的命令在本插件目录运行，也可用脚本的完整路径。用 `STUDYMATE_NODE` 指定 Node 可执行文件的绝对路径。

| 操作 | Windows PowerShell | macOS / Linux |
| --- | --- | --- |
| 查看实际数据路径 | `./sm.ps1 doctor` | `sh ./sm.sh doctor` |
| 首次创建学习目录 | `./sm.ps1 init` | `sh ./sm.sh init` |
| 打开阅读器 | `./sm.ps1 reader` | `sh ./sm.sh reader` |
| 查询命令 | `./sm.ps1 --help` | `sh ./sm.sh --help` |

全新安装先执行 `init`。已有课程先执行 `doctor` 核对路径。Windows 也可双击 StudyMate.cmd。在本机浏览器打开终端显示的一次性地址，保留终端，按 Ctrl+C 停止。请勿分享地址。服务只监听本机，闲置会过期。

## 学习与数据

- 课程按 `--workspace <绝对路径>`、`STUDYMATE_WORKSPACE`、`LEARN_WORKSPACE`、`STUDYMATE_CONFIG` 中的 workspace、已配置的共享客户端、`~/StudyMate` 依次定位。命令行参数放在子命令之前。例子为 `node cli.mjs --workspace "/home/me/Study" init`。
- 课程位于工作区的 `.learning/subjects`。独立工作区的笔记库是同目录下的 `studymate-notes`，与 `.learning` 并列。环境变量 `STUDYMATE_NOTES_HOME` 指定笔记库的父目录。用命令行选另一个全新目录时，笔记随新目录隔离。
- DSH 或反重力已经指向同一课程目录时，沿用共享笔记库。DSH 通常放在 `~/.dsh/studymate-notes`。三端不同时修改同一份数据。遇到版本或路径冲突，先核对各端配置和备份，勿改版本号骗过检查。
- 在阅读器中做题、标注或写笔记。划选课文后将问题存入答疑箱，再在 Codex 输入「答疑 编号」。问题与回复留在 `.learning/codex-qa`。系统不替你发送给其他模型。
- 下次对话说「继续上次的课，先根据我的作答出一道变式」。阅读、单次答题或跑通实验不会自动记为掌握。要带走离线快照，用 `export <新绝对路径> [科目名slug]`，打开其中的 index.html。快照不会同步作答。

## 实验与隐私

普通阅读模式不能执行实验。仅在确认任务、断言、脚本和输入可信后，使用 `reader --labs` 或 StudyMate-Labs.cmd，在终端按提示确认。需要 POSIX sh，Windows 可用 Git for Windows。实验在当前用户权限下执行，请勿运行未审查的代码。课程、笔记、问题及离线导出均可能包含私人资料，请勿放进插件目录或发布包。
