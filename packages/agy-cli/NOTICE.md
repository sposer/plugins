# NOTICE：来源与合规说明

本包（`@magpie-community/opencode-agy-cli-auth`）源自 Antigravity 桥接插件
`opencode-antigravity-bridge`，由 gitxm 整理为 `gitxm/yce-magpie-agy` 后提交到
magpie-community/plugins（plugins#785），以 MIT 协议发布。**与上游无隶属关系。** 上游版权声明原样保留在 [LICENSE](LICENSE)，
本仓新增部分的版权归 gitxm 与 yce。

## 1. 包与标识

| 项目 | 取值 |
|---|---|
| npm 包名 | `@magpie-community/opencode-agy-cli-auth` |
| 仓库 | `https://github.com/magpie-community/plugins`（`packages/agy-cli`） |
| Magpie provider ID | `agy-cli` |
| 安装 | `magpie plugin add @magpie-community/opencode-agy-cli-auth` |
| 原始仓库 | `https://github.com/gitxm/yce-magpie-agy`（包名 `@magpie-community/yce-magpie-agy`、provider ID `yce-magpie-agy`，均未发布到 npm） |

账号目录仍在 `magpie-agy-bridge/` 状态目录下。当前配置以 [README.md](README.md) 为准。

## 2. 来源基线

| 基线 | 版本指纹 | 说明 |
|---|---|---|
| 上游主干 | `DylanLIiii/opencode-antigravity-bridge@7e13b127a62e8eaa41d8de2d3eedd8afe1cfd4eb` | 上游 main 的 HEAD |
| PR #8 基线（代码底稿） | `gitxm/opencode-antigravity-bridge@acb8d84c5136d18889d7d4b91f119117b57abb74` | 分支 `fix/windows-bg-updater-popup`，父提交为上游 `7e13b12`；包含 `platform.mjs`、Windows 无弹窗修复与多步用量结算 |
| 本机补丁（`index.mjs`） | `index.mjs.patched`，md5 `38aa8d42f3e76a2536d11be63b5807a5` | 基于上游 `212179f` 的本机补丁版 |
| 本机补丁（`usage.mjs`） | `usage.mjs.patched`，md5 `df212a2c934ffd4a38d7f3ef95271c5d` | 基于上游 `7e13b12` 的本机补丁版 |
| 社区主干（默认 agent） | `magpie-community/plugins@d6656a0`（agy-cli 0.1.172） | `default-agent.mjs` 与 `tool-gate.mjs` 的底稿，见第 8 节 |

首次并入时以 PR #8（`acb8d84`）为底。本机补丁中 `acb8d84` 没有的修复，按下面的
A1–A16、U1–U6 逐项并入。两边都有、且 `acb8d84` 写法更新的部分（多步用量结算、
`requestedEffort`、`withStateLock`、`lineageVerdict`、`matchToolResults`、`inspectToolTurn`
等）保留了 `acb8d84` 的实现，没有搬运补丁版代码。以下各项记录首次并入时的变更，
不代表当前版本仍含这些实现。

## 3. `index.mjs` 并入的修复（A1–A16）

| 编号 | 内容 |
|---|---|
| A1 | 模型目录缓存：TTL 5 分钟；首次最多等 500 ms，超时先返回旧目录，后台单飞刷新；刷新失败保留上次成功结果；启动时先用 `FALLBACK_MODELS` 预热。`provider.models()` 不再每次强制执行 `agy models` |
| A2 | `listAgyModels` 在报错、超时、退出码非 0 或输出为空时返回 `null`，不再用兜底列表覆盖动态目录 |
| A3 | `execOnce` 超时立即 resolve（带 `timedOut`），子孙进程占着管道也不会挂起；后台刷新路径的计时器 `unref()`，前台调用保持 ref |
| A4 | 为 `gpt-oss-120b` 补充指向 medium 的裸名别名 |
| A5 | `modelLimits(id)`：`provider.models()` 输出每个型号的 `limit`（上下文与输出上限），与 `capabilities` 并存 |
| A6 | `findAgy` 缓存键包含 `AGY_PATH`、`PATH`/`Path`、`LOCALAPPDATA` 与 home 目录，环境变化时重新查找 |
| A7 | 无进展重复上限：同一无进展回合连续收到对不上的工具结果，前两次返回 409，第三次强制回收并重放；重放不了则返回终止性 400。`recoverStaleTurn` 区分 active、conflict、incomplete、replayed、fallthrough 五种情况 |
| A8 | `jsonError(status, message, code, { extra, headers, noRetry })`，支持把 `extra` 并入 error 对象（A7 依赖它） |
| A9 | 工具调用 30 ms 合批：相邻事件循环里到达的 MCP 调用合并到同一次响应；`Turn.next` 带等待者清理；按 `emittedIds` 去重；文本与结束事件的边界不合并 |
| A10 | `canonicalBody` 只提取开头连续的 `role=system` 消息（沿用上游 `acb8d84` 规则），保证 Claude Code 尾随的 system 通知不会触发第二轮重建会话；同时并入 `contentText`、`requestLayout`、`noteLayout` 布局追踪 |
| A11 | 诊断事件限流（60 秒窗口最多 30 条，附 `suppressed` 计数）；请求级 `req_id`；冲突事件输出 `idle_ms` 与 `pending`；过期原因细分为 finalized、dead、done、running；`layout_flip` 只在 `AGY_BRIDGE_EVENTS=verbose` 时输出 |
| A12 | `Turn.rawAcpUsages` 保存每个已记账 prompt 的原始 ACP usage 对象 |
| A13 | `addUsage` 通过 `tokenCount` 把累加结果限制为非负整数 |
| A14 | `reclaimStaleTurn` 同时清除该会话的无进展重复计数 |
| A15 | 防止 503 进程池饿死：并发上限默认值由 8 改为 16（`AGY_BRIDGE_MAX_PROCS`，`magpie.maxConcurrency` 同为 16）。`evictLRU` 分两级淘汰，第二级淘汰客户端已断开超过 30 秒（`AGY_BRIDGE_DETACHED_EVICT_MS`）的挂起工具回合，之后补交的合法 `tool_result` 会在新进程上重放。`acquireProcLocked` 遇到同会话旧回合时先判断过期并回收。历史压缩后变短的新请求判为 fork，回收旧回合 |
| A16 | 长历史重放预算：`renderInitialPromptParts` 默认限制在 112 KiB（`AGY_BRIDGE_MAX_PROMPT_BYTES`）内。先为必保段预留预算（system 说明、`</conversation_history>` 闭合标签及禁止输出工具调用声明的文字、完整的 `<current_turn>`），历史按头尾保留，超长的 `[tool result]` 保留首尾、省略中间，保证不被 agy 的 128 KiB 尾部截断切掉。agy 1.5.19 实测约在 192 KiB 处自行截断请求。当前实现不再裁剪，也不再使用 `AGY_BRIDGE_MAX_PROMPT_BYTES` 分批预载；超长输入改由官方 `PreInvocation` 钩子在同一原生回合按步注入，见第 9 节与 [README.md](README.md) |

## 4. `usage.mjs` 并入的修复（U1–U6）

| 编号 | 内容 |
|---|---|
| U1 | 去掉 win32 上直接报错 `agy bridge usage queries currently require macOS or Linux.` 的限制；接入 `agySpawnSpec`，兼容 `.cmd` 与 `.bat`，使 Windows 上的 `magpie quota` 可用 |
| U2 | `spawn` 只在非 Windows 上使用 `detached`，Windows 上一律 `windowsHide: true` |
| U3 | Windows 进程树清理：先执行 `taskkill /T /F /PID` 清除进程树，只有 `taskkill` 失败或超时才补 `SIGKILL`，避免提前杀掉父进程导致 `taskkill` 漏杀子树。父进程正常退出后延迟 30 ms 再清理进程树；`finish()` 只在出错或子进程仍在运行时清理 |
| U4 | Windows 上拦截浏览器启动：写入内容为 `@exit /b 1` 的 `open.cmd`，并让 `BROWSER` 指向它 |
| U5 | PATH 大小写去重：删除非大写的 `Path` 键，继承 `env.PATH`，没有时回落到 `env.Path` |
| U6 | 临时目录删除遇到 `EBUSY`、`EPERM`、`ENOTEMPTY` 时，先等待在途的 `taskkill` 释放目录句柄，再最多重试 4 次，每次间隔递增 50 ms |

## 5. 包与文档层改动

- 包名改为 `@magpie-community/opencode-agy-cli-auth`，版本 `0.1.0`，`repository` 指向 magpie-community/plugins 的 `packages/agy-cli`。
- `magpie.maxConcurrency` 与 `AGY_BRIDGE_MAX_PROCS` 默认值统一为 16。
- `README.md`、`README.en.md` 整篇重写，`LICENSE` 追加本仓版权行。原仓库的 `HANDOFF.md` 不随包发布。
- `NOTICE.md`（本文件）与 `LICENSE` 一并随包发布。

## 6. 版权

[LICENSE](LICENSE) 保留上游版权行 `Copyright (c) 2026 DylanLIiii`，并依次列出
`Copyright (c) 2026 gitxm` 与 `Copyright (c) 2026 yce`。MIT 正文未作修改。

## 7. 包名与 provider ID 迁移

原包 `magpie-agy` 0.2.0 的 provider ID 为 `antigravity-bridge`。迁移到本包时：

1. **provider ID 变化**：Magpie 中的 provider 变为 `agy-cli`。所有写着旧 ID 的模型名
   （`antigravity-bridge/<模型>`，或从 GitHub 安装 `gitxm/yce-magpie-agy` 时的 `yce-magpie-agy/<模型>`）
   都要改成 `agy-cli/<模型>`，包括路由组和会话里的模型引用。
2. **登录态**：登录状态按 provider ID 记录。切换后需要在新 provider 上重新登录，或者把登录记录改名。
3. **切换顺序**：先安装新包，确认新 provider 能返回 200，再逐个改模型名；旧包最后移除。

原生 TUI 不续接旧包的本地进程或会话记录；本包只续接自己在当前进程内保留的原生会话，其余新用户回合使用请求所带的历史。
## 8. 默认 agent 回退与私有自定义 agent（D1–D3）

agy 自 1.5.17 起曾对自定义 agent 的会话按约 4 倍额度计费，本包当时据
`docs/decisions/005-run-agy-on-its-default-agent.md` 将 TUI 与 `/usage` 切到默认
agent，并引入下表 D1–D3。Google 于 2026-11-30 在服务端撤回该 4 倍计费变更后，本包
据 `docs/decisions/008-default-to-custom-main-agent.md` 将 TUI 默认改回工作目录内的
私有自定义 agent（`main`，`tools: []`），同时保留 D1–D3 作为关闭 `custom_agent` 开关
时的热回退路径；`/usage` 仍运行在默认 agent 上。

| 编号 | 内容 |
|---|---|
| D1 | `tool-gate.mjs` 取自 `d6656a0`，只改了一行注释：PreToolUse 钩子按名单放行（支持尾部 `*` 前缀），其余调用与无法解析的输入一律拒绝 |
| D2 | `default-agent.mjs` 取自 `d6656a0`，写会话目录的 `AGENTS.md`、`.agents/skills.json` 与 `.agents/hooks.json`，Windows 上另写 `.agents/tool-gate.cmd`。省去了内容不变时跳过写入的改名写法、旧 agent 目录清理和放行 agy 全部工具的选项 |
| D3 | 桥接回合只放行客户端工具 `mcp_bridge_<名称>`，纯文本回合与 `/usage` 一律拒绝；TUI 转录接受钩子拒绝与参数校验失败的记录，未被拒绝的 agy 自带工具调用仍返回 HTTP 502 |

## 9. 单次生成多步输入与常驻终端复用

本包据 `docs/decisions/009-inject-oversized-agy-input-steps.md` 移除 `AGY_BRIDGE_MAX_PROMPT_BYTES`、多批预载回合与批次游标恢复，改为通过 `input-steps.mjs` 与 agy 官方 `PreInvocation` 钩子在单次原生生成内按固定 144 KiB 步长注入完整请求；普通续接优先复用同一兼容的常驻 agy 终端，与活跃回合共用 `AGY_BRIDGE_MAX_PROCS` 名额，失效、回收或不兼容时回退到磁盘 `--conversation` 续接。当前行为见 [README.md](README.md)。
