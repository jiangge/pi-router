# pi-router

Pi 的智能路由层，提供多级故障转移与可观测性。

[![CI](https://github.com/jiangge/pi-router/actions/workflows/ci.yml/badge.svg)](https://github.com/jiangge/pi-router/actions/workflows/ci.yml) [![npm version](https://img.shields.io/npm/v/pi-router)](https://www.npmjs.com/package/pi-router) [![npm downloads](https://img.shields.io/npm/dm/pi-router)](https://www.npmjs.com/package/pi-router) [![license](https://img.shields.io/npm/l/pi-router)](./LICENSE)

[English](./README.md) | 简体中文

## 目录

- [特性](#特性)
- [快速开始](#快速开始)
- [命令](#命令)
- [工作原理](#工作原理)
- [配置参考](#配置参考)
- [性能](#性能)
- [卸载](#卸载)
- [架构](#架构)
- [延伸阅读](#延伸阅读)
- [许可](#许可)

## 特性

- **Auto Router 模式** — 选择 `router/auto` 即可全自动路由
- **指定模型路由** — 选择 `router/your-model-id`，在该模型配置的通道间路由，支持故障转移、熔断器、粘性路由及可选的 `fallbackModels` 降级
- **虚拟模型组** — 定义 `router/plan`、`router/execute`、`router/review` 等命名组，出现在 `/model` 中，按顺序在成员模型间故障转移，并可为每个成员单独设置思考强度（见[命名模型组（V2）](#命名模型组v2)）
- 同一模型跨多个提供商的通道故障转移
- 模型降级与上下文迁移
- 按延迟、能力、成本或手动顺序的智能路由
- 熔断器与冷却保护
- **配额感知冷却** — 提供商配额拒绝（Claude 5h/7d 窗口、Codex 用量上限）按账号或模型家族冷却到提供商给出的重置时间，所有别名、所有 pi 进程共享，到期后自动回到首选顺序
- **持久化粘性路由** — 记住上次成功的通道，重启后仍有效
- 决策日志、延迟追踪与健康监控
- 底部状态栏显示当前活跃的提供商通道
- 所有命令支持交互式菜单和 Tab 补全
- 交互式配置向导
- 延迟加载与缓存，快速启动

## 命名模型组（V2）

新增 `groups`，入口就是 `router/plan`、`router/execute`、`router/review`，在 `/model` 与普通 router 模型并列。完整示例包含方案、执行、审查三个组；审查组用于代码审查类任务，成员为 `example/codex-auto-review` 与 `example/gpt-6.1-sol`。成员必须精确引用已有 `models[].id`，如 `router/example/claude-opus-5-5`；不解析短名，不接受直连 provider、嵌套组、`router/auto` 或 magpie `group/`、`auto/` 动态叶子。组名以小写字母开头，其后仅小写字母、数字、`_`、`-`，总长 1–64；不得与普通模型或 `auto` 同名。最多 128 组，每组 1024 成员。

- 按成员配置顺序，先用尽成员渠道，再切下一成员；保留渠道价格/额度/健康策略，**组内忽略成员 fallbackModels**，耗尽不逃逸。
- 默认独立会话亲和 `session + returnToPreferred=false`；执行组可设 `turn + returnToPreferred=true`，下一用户轮恢复首选，工具循环不切轮。组 pin 不读写成员旧 sticky，不持久化。
- `/router reset plan` 只清该组亲和，不抹除共享成员健康。会话切换/分支和组或成员定义变化会清亲和。
- 每次组请求默认共享 **4 次尝试 / 120000 ms** 预算；可设组 `failoverBudget`，与全局按维度取更严格者。跳过不计尝试；取消、预算耗尽及提交后错误立刻停止，已输出正文/思考/工具后不换模型续写。
- 也可以不用手写 JSON：运行 `/router config wizard`，在**第 7 步（模型组）**里交互式新建/编辑组、排列成员顺序，并可为每个成员单独设置 thinking 等级。
- 组目录声明保守共同能力，每个真实候选仍无条件做准入检查（不依赖经济策略开关）；元数据不明不编造默认能力。保留完整上下文及工具结果，不静默截断/摘要。跨模型思考/工具历史使用已知宿主适配器转换；不明自定义 API 拒绝不安全历史。窗口不够需用户显式压缩。目录零 cost 不是免费报价。
- 保存和完整/顺序向导保留 groups 与所引用的显式模型映射；sync 保留引用中的离线模型并跳过与组同名的导入。请求时热更新拒绝非法配置并保留最近合法版本；选择器新增/删改条目请 `/reload`。

[可复制完整示例](./examples/router-groups.config.json) 使用完整的上游全名格式，没有新短名别名系统；需要已有对应真实 provider 注册。示例中的 provider 名为占位名，套用时换成你自己已注册的真实 provider 与模型全名；示例只证明格式与引用关系，不证明在线可用、工具能力、价格或厂商身份。

## 快速开始

### 1. 安装

```bash
# 从 npm 安装（发布后）
pi install npm:pi-router

# 或从 GitHub 安装
pi install git:github.com/jiangge/pi-router

# 或从本地目录安装（开发用）
pi install /path/to/pi-router
```

详见 [INSTALL.md](INSTALL.md)。

### 2. 配置

推荐：运行交互式向导。

```bash
/router config wizard
```

向导步骤：

1. 路由策略（`channelFirst` / `custom`）
2. 排序策略（`latency` / `capabilityFirst` / `cost` / `manual`）
   - `capabilityFirst` 按每条 route 实际指向的上游模型能力排序；能力未知或同分时保持配置顺序。
3. 自动同步（推荐 `启用` / `禁用`）
4. 健康探测（推荐 `禁用` / `10 分钟`）
5. 粘性模式（`启用` / `禁用`）
6. 可选：调整通道顺序

**渠道分类**：向导会自动将渠道分为三类：

- 🔵 **OAuth**（官方）- AI 提供商的官方 API 端点（如 `api.anthropic.com`、`api.deepseek.com`）
- 🟡 **Aggregator**（第三方）- 第三方聚合服务
- 🟢 **Free**（本地）- 本地部署和免费服务

分类依据：
- `auth.json` 中的 OAuth 标记（`type: "oauth"`）
- 官方域名白名单（覆盖 40+ 提供商，包括 Anthropic、OpenAI、Google、DeepSeek、Qwen、GLM、Kimi 等）
- 本地 URL 检测（`localhost`、`127.0.0.1`）

配置文件使用与 pi 相同的 agent 目录：

```text
~/.pi/agent/pi-router.json
```

如果设置了 `PI_CODING_AGENT_DIR`，pi-router 也会跟随该目录读取和写入 `models.json`、`auth.json` 与 `pi-router.json`。

当前开发版本面向 pi `0.84.4` 至 `1.x`（已在 `1.3.0` 上验证）和 Node.js `22.19+`。Pi 核心包由正在运行的宿主 Pi 提供；pi-router 不会安装重复的 `pi-coding-agent`、`pi-ai` 或 `pi-tui`，也不会在项目内生成 `node_modules/.bin/pi`。高级用户可直接编辑配置文件。同时会生成参考说明文件：

```text
~/.pi/agent/pi-router.README.md
```

参考配置示例见 [examples/router.config.json](examples/router.config.json)。

### 3. 使用

在 pi 中选择 Auto Router 模型：

```text
/model router/auto
```

所有请求将按你配置的策略和模型链自动路由。

也可以选择特定模型的路由版本：

```text
/model router/your-model-id
```

pi-router 会：

- 按策略顺序尝试通道
- 出错时自动故障转移
- 应用熔断器与冷却规则
- 可选降级到备用模型
- 记录健康状态和延迟信息
- 在底部状态栏显示活跃通道（如 `via anthropic`）
- 记住上次成功的路由，下次优先使用（粘性模式）

注意：pi `0.99+` 新增了原生虚拟模型（`pi.registerVirtualModel()`），而 Pi 文档示例注册的正是 `router/auto`，与 pi-router 使用的 ID 相同。两者同时加载时，取决于加载顺序，要么该扩展注册失败（报 "conflicts with a physical model"），要么 pi-router 的 `router/auto` 被遮挡。自己编写虚拟模型时请使用其他 provider，如 `my-router/auto`。Pi 自带的 `jev-router` 示例使用 `jev/auto`，不会冲突。

## 命令

直接运行 `/router` 打开交互式菜单，或使用 Tab 补全。

### 配置

```text
/router config wizard    # 交互式配置向导
/router config order     # 仅调整已有模型/渠道顺序
/router config show      # 显示当前配置
/router config reset     # 重置为默认配置
```

快捷方式：

```text
/router config w         # = wizard
/router config o         # = order
/router config s         # = show
/router config r         # = reset
```

### 监控

```text
/router status           # 显示配置摘要
/router list             # 列出已配置的路由模型
/router explain          # 显示故障、延迟、健康、熔断状态、配额冷却
/router quota            # 显示提供商配额冷却（作用域、窗口、来源、重置时间）
/router quota clear <s>  # 提前解除某个配额作用域（或 all），同时清除当前进程中相关的别名冷却
/router decisions        # 显示最近的路由决策
/router probes           # 显示后台健康探测结果
/router pricing          # 显示各通道定价明细
```

### 粘性路由

```text
/router sticky           # 显示当前粘性路由记录
/router sticky clear     # 清除所有粘性记录（从头开始路由）
/router sticky clear <m> # 清除指定模型的粘性记录
/router reset            # 重置路由指针到链条 index 0（粘性 + 活动通道 + 冷却 + 熔断 + 失败历史 + 配额冷却）
/router reset auto       # 同上，作用于 auto 链（保留配额冷却）
/router reset <m>        # 同上，作用于单个模型（重载后依然生效）；同时解除阻断该模型的配额作用域
```

### 管理

```text
/router sync             # 检查 models.json 与 auth-only builtin 模型变更
/router sync accept      # 应用检测到的模型变更
/router diff             # 预览配置差异
```

`/router sync` 会同步 `models.json` 中显式声明的 provider 与模型，
也会同步只在 `auth.json` 中认证过的 provider 对应的 builtin 模型。
显式配置为 `models: []` 的 provider 仍保持禁用。已废弃模型会被静默过滤。

## 工作原理

### Auto Router（`router/auto`）

选择 `router/auto` 时，pi-router 管理完整的模型链：

```text
用户请求: router/auto
    ↓
检查粘性记录 → 找到 "model-X@channel-Y"？
    ↓ 是                     ↓ 否
优先尝试粘性路由          按策略顺序路由
    ↓ 失败                   ↓
清除粘性，回退到策略顺序
    ↓
channelFirst: Model-A[ch1,ch2,ch3] → Model-B[ch1,ch2] → ...
custom:       按 customOrder 中显式配置的 model@channel 顺序尝试
    ↓
成功: 更新粘性记录，流式返回响应
    ↓
底部状态栏显示: via <channel-name>
```

### 同模型，不同提供商

示例：

```text
尝试通道: Provider-A -> Provider-B -> Provider-C
```

典型流程：

```text
用户请求: router/example-model
    ↓
路由器拦截
    ↓
尝试 Provider-A -> Provider-B -> Provider-C
- 检查冷却
- 检查熔断器
- 转发到真实提供商
- 出错: 记录故障，尝试下一个
    ↓
所有通道失败，尝试备用模型
    ↓
流式返回事件给用户
```

### 粘性模式

粘性模式记住上次成功的路由，下次优先尝试：

```text
请求 1: Provider-A 成功 → sticky = Provider-A
请求 2: 优先尝试 Provider-A → 成功
请求 3: Provider-A 失败 → 清除粘性, 尝试 Provider-B → 成功 → sticky = Provider-B
请求 4: 优先尝试 Provider-B
...
（重启 pi 后仍有效）
```

使用 `/router sticky clear` 重置粘性，从头开始路由。

### 熔断器

```text
失败次数: 0 -> 1 -> 2 -> 3 -> 4 -> 5 (开启)
    ↓
在冷却窗口内阻断请求
    ↓
半开: 允许一次测试请求
    ↓
成功 -> 关闭
失败 -> 再次开启
```

### 配额冷却

> **升级提示：** 配额冷却**默认开启**。如需关闭，在 `pi-router.json` 中设置
> `"quota": { "enabled": false }`（之后路由行为与以前一致：配额类失败使用别名冷却，
> 并计入熔断器和健康状态）。若某个冷却看起来不对，用 `/router quota` 查看，
> 再用 `/router quota clear <scope>`（或 `/router quota clear all`）在所有 pi 进程中解除。

配额属于账号或模型家族，而不是某个路由别名。`router/expert`、`router/heavy`、
`router/normal` 都优先使用同一个 Claude 订阅时，一次配额拒绝会同时冷却它们，
时长正好是提供商给出的重置时间：

```text
expert → claude-bridge: "Claude quota exceeded — rate limit (seven_day)"
         + anthropic-ratelimit-unified-status: rejected, reset: <7d 重置时间>
    ↓ 记录作用域 account:provider:claude-bridge，直到 <reset + 30s>
heavy / normal → 跳过 claude-bridge（skipped: quota）→ 直接走 openai-codex
    ↓ 重置时间已过
下一个请求 → 只放行一个探测请求到 Claude（其余请求继续走 Codex）
    ↓ 探测成功输出内容 → 清除作用域，粘性/亲和回到 Claude
```

- **重置时间来源**：pi-router 包装每次上游调用的 `onResponse`，读取
  `anthropic-ratelimit-unified-*` 头（pi-claude-bridge 根据 Claude Code 限流事件重建，
  或原生 Anthropic API 返回）。使用被拒窗口的 `reset`，并延长到其他已满的计划窗口
  （5h 已重置但 7d 仍满时，冷却到 7d 重置）。也会使用 Codex 的相对时间提示
  `Try again in ~N min`。普通 HTTP 429 + `Retry-After` 在开启
  `failoverBudget.respectRetryAfter` 时按模型作用域冷却。只看最近一次响应（SDK 重试成功的
  429 会被忽略），且只有失败本身是限流（429 / rate-limit 文本）时才使用：超时或连接错误
  仍使用原本的短冷却。bridge 错误文本里的
  `resets 10:00:00` 没有日期和时区，从不解析。
- **作用域**：5h / 7d / overage 窗口为 `account:<label>`（配置的标签）或
  `account:provider:<provider>`；每家族周窗口为 `<account>/family:opus|sonnet`
  （只触发 Opus 周上限时 Sonnet 仍可用）；单模型限制为 `model:<provider>#<model>`。
- **没有元数据？** 保持现有行为：对失败的别名应用配置的固定冷却。若错误文本带有
  claim（bridge）或 Codex 用量上限代码，则把固定冷却应用到账号/家族作用域。
- **共享且持久**：冷却保存在 `<agentDir>/pi-router/quota-cooldowns.json`
  （文件 0600、目录 0700，加锁写入），交互式 pi、pi-proxy-gateway 与重启后都能看到。
  Windows 上 POSIX 权限位不生效，文件继承用户配置目录的权限。
- **故障时放行**：配额存储错误永远不会让请求失败。
  - 配额文件无法写入时（目录只读或无权限、磁盘已满，或 Windows 上其他进程/杀毒软件占用
    导致 `EPERM`/`EBUSY`；Windows 下会短暂重试 rename），冷却先保存在当前进程内存中，
    等文件可写后再写入。最多排队 256 个操作（尽量每个作用域只保留一个）；进程退出时
    仍在排队的操作会丢失。
  - 其他进程持有锁时，到期探测按 “probe in progress” 处理，直接使用备用路由，由持锁
    进程的探测决定结果。Windows 上创建锁文件时遇到 `EPERM`/`EBUSY`（旧锁文件仍在删除中）
    也按锁被占用处理，并在锁超时前持续重试。
  - 存储完全无法写入时，到期探测仍会发出，租约只保存在内存中：同一进程内每个作用域只有
    一个请求探测，但其他进程看不到这个租约，可能各自探测一次。到期的配额不会被无限期阻断。
  - 锁或写入失败后，存储会等待约 1 秒再访问文件。若是锁被占用，这 1 秒内的到期探测直接
    使用备用路由，因此其他进程持锁期间，到期账号最多约每秒重试一次。
- **到期恢复首选**：因配额被挤到备用路由的粘性、亲和、模型组与 auto 记录会记住作用域；
  作用域失效后，在下一个请求边界释放——新的用户轮次，或最后一条消息来自用户的请求
  （网关请求），不会在工具循环中途切换（超长自主工具循环有 30 分钟兜底释放）。
- 普通 `Retry-After` 冷却属于短暂限流：到期后直接恢复使用该模型，不需要单次探测。
- 已被生效中的配额作用域覆盖的配额失败不计入熔断器和健康状态（路由在重置时恢复）。其他失败
  照旧计入，包括 `quota.enabled=false` 时的配额类错误，以及没有重置信息的错误（如 OpenAI
  `insufficient_quota`：保留别名冷却，多次失败后照常打开熔断）。
- `/router reset`（all）清除所有配额作用域；`/router reset <model>` 清除阻断该模型路由的
  配额作用域。作用域是共享的，因此同一账号/家族上的所有别名、所有 pi 进程都会一起解除。
  `/router reset auto` 不动配额作用域。
- 健康探测与摘要生成会跳过被配额阻断的账号。

通过可选的顶层 `quota` 配置（所有字段可选）：

```json
"quota": {
  "enabled": true,
  "providers": {
    "claude-bridge": { "account": "claude-main" },
    "anthropic": { "account": "claude-main" },
    "openai-codex": { "scope": "account" }
  },
  "allowOverage": true,
  "maxResetMs": 691200000
}
```

| 字段 | 默认 | 含义 |
|---|---|---|
| `enabled` | `true` | 设为 `false` 完全关闭配额冷却 |
| `providers.<id>.account` | provider id | 共享标签：同一订阅下的 provider（如 `claude-bridge` 与原生 `anthropic`）共享一个冷却 |
| `providers.<id>.scope` | `account` | `model` 强制该 provider 按模型冷却 |
| `allowOverage` | `true` | 被拒窗口仍由 Extra Usage 承接时不冷却；设为 `false` 则改为故障转移，不消耗 Extra Usage |
| `maxResetMs` | 8 天 | 提供商重置时间上限（普通 `Retry-After` 仍为 24 小时上限） |

该配置严格校验；配置无效时会提示并关闭配额冷却，但路由照常工作。

`/router quota` 与 `/router explain` 的 “Quota Cooldowns” 部分显示每个作用域的窗口、
来源（`bridge-unified-headers`、`anthropic-429`、`retry-after`、`codex-text`、`fixed`）、
本地时区的绝对重置时间、记录时间以及受影响的路由。所有路由都被配额阻断时，错误信息会给出
重置时间（或 “reset passed, probe in progress”）。

**已知限制**

- 第一个撞上拒绝的进行中请求仍会失败转移（只有提供商响应后才知道）。函数调用轮次中，
  bridge 可能把响应后的拒绝留到下一次调用，每个账号最多多一次失败的续写。
- Codex 默认使用 WebSocket 传输，不会调用 `onResponse`；Codex 的重置时间只能尽力从
  错误文本获取（暂未使用 `x-codex-*` 头）。WebSocket 下 pi-ai 只给出服务器消息
  （`Codex error: The usage limit has been reached`），不含错误码和重置时间；只有带
  `Codex error:` 前缀的这段文本会被识别，并按配置的固定冷却阻断整个账号。其他提供商
  返回的同一句话不会被当作配额错误；其他 WebSocket 文案退回到别名冷却。
- 每个作用域取 `max(until)`，不会提前缩短；重置时间过长（8 天上限、未知 claim）时用
  `/router quota clear <scope>` 解除。
- 只发送工具续写的会话会保留被挤开的粘性记录，直到下一条用户消息（或 30 分钟兜底释放）。
- 超过 `maxResetMs` 的重置（如按月的 overage 限额）会被截断：每 8 天多尝试一次。
- 未知 claim 名按整个账号处理（只记录一次日志）。
- `/router quota clear` 会在所有进程中解除共享的配额作用域，但它顺带清除的别名冷却只存在于
  内存中，因此只清除当前进程的；其他进程的别名冷却最多再保留 `failover.cooldownMs`。
- 配额存储写入时会在主线程上同步等待文件锁（最多 150 ms）。只在配额状态变化时发生
  （配额拒绝、到期探测、clear 或 reset），普通请求不会触发；但多进程争用时可能让 TUI
  或其他流短暂卡顿。

### 上下文迁移

切换模型时：

1. `summary` 模式：对对话进行摘要
2. 如需要，清理不兼容的上下文字段
3. 将适配后的上下文转发给备用模型

## 配置参考

### 主配置文件

```text
~/.pi/agent/pi-router.json
```

### 常见配置

```json
{
  "strategy": "channelFirst",
  "sortBy": "latency",
  "autoSync": true,
  "sticky": true,
  "healthProbe": {
    "enabled": false
  },
  "models": [
    {
      "id": "example-model",
      "channels": ["Provider-A", "Provider-B", "Provider-C"]
    }
  ]
}
```

### 全局选项

```json
{
  "strategy": "channelFirst",
  "auto": true,
  "sortBy": "latency",
  "autoSync": true,
  "sticky": true,
  "request": {
    "timeoutMs": 120000,
    "maxRetries": 0,
    "maxRetryDelayMs": 1000,
    "maxTokens": 32768
  },
  "footer": {
    "rightAlignRoute": true,
    "statusLine": true
  },
  "contextTransfer": "summary",
  "summaryModel": "optional-summary-model",
  "summaryPrompt": "optional custom prompt",
  "summaryMaxTokens": 2000,
  "failover": {
    "cooldownMs": 60000
  },
  "healthProbe": {
    "enabled": false,
    "intervalMs": 600000,
    "timeoutMs": 10000,
    "probeMessage": "Red, green, yellow — just tell me which color you like best."
  }
}
```

后台功能默认值：

- `autoSync` 默认为 `true`。它只检查本地 `models.json`/`auth.json` 变化并提示同步；不会执行健康探测，也不会调用模型提供商。
- `healthProbe.enabled` 默认为 `false`，并且是后台健康检测的唯一开关。如果设为 `true`，pi-router 会按 `intervalMs` 间隔把 `probeMessage` 发送给真实上游模型（例如每 10 分钟一次）。这些是真实 API 调用，可能产生额外用量/费用。
- `healthProbe.probeMessage` 需大于 10 个字符。部分第三方渠道会拒绝过短消息（如 `"ping"`）作为测活探针。若配置值缺失或过短，pi-router 会自动回退到安全默认值。
- `debug: true` 会把路由决策、每次尝试的延迟与已脱敏的上游错误追加写入 `logDir`（默认 `~/pi-data/pi-router/logs`）下的 `router-<日期>.log`。用于排查"模型明明正常却被切换"、"所有路由耗尽"等场景。凭据类字段在写入文件或控制台前会被脱敏。也可设置环境变量 `PI_ROUTER_DEBUG=1` 输出到控制台。`/router explain` 会显示 debug 状态与日志目录。

Footer 默认行为：

- `footer.rightAlignRoute` 默认 `true`：当 router 状态活跃时，pi-router 会替换 pi 的 footer，以便右对齐路由状态
- 将 `footer.rightAlignRoute` 设为 `false` 可保留 pi 内置 footer 布局
- `footer.statusLine` 默认 `true`：禁用替换 footer 时，pi-router 仍会显示简短的内置状态项
- 将 `footer.statusLine` 设为 `false` 可关闭该 fallback 状态项

### 摘要 AI 的默认行为

默认行为：

- 不要求设置 `summaryModel`
- 如果当前上下文能装进目标模型的上下文窗口，pi-router 跳过摘要生成，直接转发完整上下文
- 需要摘要时若未设置 `summaryModel`，pi-router 优先使用目标模型生成摘要
- 如果 AI 摘要生成失败，pi-router 回退到纯文本非 AI 摘要路径
- `summaryMaxTokens` 默认为 `2000`

可选的专用摘要 AI 配置：

```json
{
  "contextTransfer": "summary",
  "summaryModel": "cheap-summary-model",
  "summaryPrompt": "Summarize the conversation for model handoff.",
  "summaryMaxTokens": 2000
}
```

`summaryModel` 支持两种格式：

- `model-id`
- `model-id@provider`

### 单模型选项

```json
{
  "id": "example-model",
  "aliases": ["Example-Model", "proxy/example-model"],
  "channels": ["Provider-A", "Provider-B"],
  "modelByChannel": {
    "Provider-B": "proxy/example-model"
  },
  "sticky": true,
  "sortBy": "latency",
  "contextTransfer": "summary",
  "fallbackModels": [
    {
      "id": "fallback-model",
      "channels": ["Provider-A", "Provider-B"]
    }
  ],
  "failover": {
    "cooldownMs": 30000
  }
}
```

别名字段允许一个面向 Pi 的 canonical router 模型归并不同 provider 的真实上游模型 ID，而无需修改 `models.json`：

- `id` 是在 Pi 中选择的 canonical `router/<id>` 模型
- `aliases` 列出可视为同一真实模型的上游模型 ID，用于 sync/grouping
- `modelByChannel[channel]` 指定该 provider 需要发送的精确上游模型 ID
- 如果没有 `modelByChannel`，pi-router 会依次尝试 `id` 和 aliases 在该 channel 下的真实模型

如果同一个 provider 同时提供 canonical 上游 ID 和变种 ID，可使用 `routes` 让两个条目在排序界面中独立出现：

```json
{
  "id": "example-model",
  "aliases": ["proxy/example-model"],
  "routes": [
    { "channel": "Provider-B" },
    { "channel": "Provider-B", "model": "proxy/example-model" }
  ]
}
```

config/order UI 会把第二个条目显示为 `Provider-B (proxy/example-model)`，但保存的是结构化 route，不会把显示文本写入 channel。custom 策略也支持 `customRoutes` 来区分这些同 provider 的 route 条目。

pi-router 也会通过可选的 `Symbol.for("pi.routing.registry.v1")` 协议暴露当前真实路由，并从 `Symbol.for("pi.cache.hints.v1")` 读取可选缓存提示。这样可以用协议方式集成缓存/状态类扩展，同时保留上游 assistant message 的真实 metadata 供缓存统计使用。

### 手动编辑

可直接编辑 `~/.pi/agent/pi-router.json`。

编辑后：

```text
/reload
```

或重启 pi。

## 性能

pi-router 针对快速启动和最小开销进行了优化。

### 启动优化

- 智能文件哈希缓存
- 延迟加载 `models.json`
- 延迟启动健康探测
- 减少重复文件 I/O

### 典型提升

| 场景 | 优化前 | 优化后 | 提升 |
|------|--------|--------|------|
| 热缓存 | ~50-80ms | ~5-15ms | ~80% |
| 冷缓存 | ~50-80ms | ~30-50ms | ~40% |
| autoSync 禁用 | ~30-50ms | ~5-10ms | ~80% |
| healthProbe 禁用 | ~40-60ms | ~5-15ms | ~75% |

详见 [PERFORMANCE_OPTIMIZATION.md](PERFORMANCE_OPTIMIZATION.md)。

## 卸载

```bash
# npm 安装
pi remove npm:pi-router

# git 安装
pi remove git:github.com/jiangge/pi-router

# 本地安装
pi remove /path/to/pi-router
```

配置文件不会自动删除。

```bash
rm -f ~/.pi/agent/pi-router.json ~/.pi/agent/pi-router.README.md
```

## 架构

详见 [ARCHITECTURE.md](./ARCHITECTURE.md)。

## 延伸阅读

- [INSTALL.md](./INSTALL.md)
- [TESTING.md](./TESTING.md)
- [ARCHITECTURE.md](./ARCHITECTURE.md)
- [CHANGELOG.md](./CHANGELOG.md)

## 许可

MIT

## 致谢

基于 [pi coding agent](https://github.com/pi-agi/pi-coding-agent) 扩展 API 构建。
