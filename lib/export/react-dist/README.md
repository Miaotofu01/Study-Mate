# 随包发的 React production 构建（`lib/export/react-dist/**`）

**这不是我们的源码**，是 [React](https://react.dev/) **19.3.1** 的四份 production 构建
（MIT，Meta Platforms；许可见同目录 `LICENSE`）。它随 npm 包一起发出去，于是**装好就能导出**：
导出的离线页面跑的是阅读端本体（`lib/client.js`，一个 React 组件），产物必须自带一份能跑的
React——以前是「导出时在这台机器上找一份」，一台只装了 StudyMate 的机器一条候选都命中不了
（`[EXPORT_REACT_MISSING]`，见 #350）。

| 文件 | 是什么 | 大小 |
| --- | --- | --- |
| `react/cjs/react.production.js` | `react` 的 production 构建 | 18,040B |
| `react-dom/cjs/react-dom.production.js` | `react-dom`（核心） | 7,326B |
| `react-dom/cjs/react-dom-client.production.js` | `react-dom/client`（`createRoot` 那一半，最大的一份） | 625,168B |
| `scheduler/cjs/scheduler.production.js` | `scheduler`（React 的调度器，`react-dom` 的依赖） | 10,181B |
| `LICENSE` | MIT（Meta Platforms）。随包发与随导出产物发都是许可证的要求，别删 | 1,088B |

四份合计 ≈660KB。**四个是一组**：少任何一个，`resolveReact()` 都会跳过「随包」这条候选
（缺件不是降级——页面起不来），并在 `ReactMissingError.tried` 里写清缺的是哪个文件。

## 为什么随包发，而不是「安装时让用户装一份」

与 `lib/katex/**` 同一条先例（见那个目录的 README）。KaTeX 缺了只是公式降级，React 缺了
页面直接起不来；把「装 React」留给学生，等于让导出在一台干净的机器上默认失败。而 React 的
production 构建是稳定的静态字节，入库、随 `files` 发出去，成本就是这 660KB。

**这不违反「前端依赖只许用构建期依赖、React 由宿主提供」**（`docs/规范/工程约束.md` §三）：
那一条管的是打包进阅读端 bundle 的代码（`dist/client.js` 的 externals 仍是 `react`，由宿主
提供）；这里是**导出产物**自带的一份副本，走 `lib/export/plan.ts` 的 `third_party` 清单与
`vendor/` 目录，和 KaTeX 一样是「随副本分发的静态资产」。

## 谁在读它（别在两处各写一份路径）

- `lib/export/react.ts`——唯一的清单与解析器：`REACT_VERSION`、`REACT_DIST_DIR`、
  `BUILT_FILES`（本目录的四条相对路径）、`resolveReact()` / `reactCandidates()`；
- `lib/export/plan.ts`——把四份字节包成 `vendor/*.production.js`、把 `LICENSE` 落成
  `vendor/LICENSE.react`，并在 `export.json` 的 `third_party` 里记包内相对路径（**不许出现
  机器路径**，泄漏守卫会红）；
- `lib/tools/export.ts` 与 `bin/studymate.mjs export`——导出入口先 `resolveReact()`，
  缺件当场给一句能照着做的话，而不是等任务起了再报「任务失败」。

想**换一份** React（比如本地改了 React、或要验另一版）：设 `STUDYMATE_REACT_DIR=<装着
react 的目录>`，它排在「随包」前面；这一条也是测试套件用的注入点。

## 更新步骤

1. `npm pack react@<版本> react-dom@<版本>`（scheduler 是 `react-dom` 的依赖，版本跟它走——
   目前是 0.28.0）。从 tarball 里取这四个文件：`react/cjs/react.production.js`、
   `react-dom/cjs/react-dom.production.js`、`react-dom/cjs/react-dom-client.production.js`、
   `scheduler/cjs/scheduler.production.js`，以及 `react/LICENSE`；
2. **四份一起换**，并改 `lib/export/react.ts` 的 `REACT_VERSION`（套件会拿它跟三份构建自报的
   版本对一遍；scheduler 的 production 文件里没有版本串，别拿它断言）；
3. 跑 `node --test scripts/tests/test_export_react_bundle.mjs`：四份在盘、版本对账、空环境
   命中「随包」、`upstream` 是包内相对路径、缺件时 `tried` 说清缺哪份——都在这一份里；
4. 再跑 `node --test scripts/tests/test_export_static_page.mjs` 与 `node scripts/release/export_guard.mjs`
   （产物形状与泄漏守卫），最后 `npm test`。
