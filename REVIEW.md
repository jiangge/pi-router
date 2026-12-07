# pi-router 代码审查报告

审查范围：当前仓库的扩展入口、路由与流转发、配置/向导、配额与 allowance、断路器、日志及现有测试。以下发现基于初始静态审查，后续修复和验证记录见文末。

## 发现

### 1. 健康探测失败会永久占用半开断路器试探位

- **严重程度：高**
- **位置：** [index.ts](/home/codrdev/review/pi-router/index.ts:6891)、[index.ts](/home/codrdev/review/pi-router/index.ts:6961)、[reliability/circuit-breaker.ts](/home/codrdev/review/pi-router/reliability/circuit-breaker.ts:45)
- **问题说明：** `probeChannel()` 先调用 `canAttemptChannel()`；当断路器已从 open 到期转为 half-open 时，该调用会把 `halfOpenInFlight` 置为 `true`。探测失败进入 `catch` 后只更新探测结果并记日志，没有调用 `releaseCircuitAttempt()`。后续 `canAttemptCircuit()` 会因 `halfOpenInFlight` 一直为真而拒绝请求；如果没有另一个能成功完成并记录结果的探测，这条路由会持续被挡住。
- **依据：** `canAttemptCircuit()` 的 half-open 分支明确以 `halfOpenInFlight` 阻止后续请求（断路器文件第 45–52 行）；探测失败路径（`index.ts` 第 6961–6976 行）不记录 circuit outcome，也不释放该状态。注释说明探测失败不应改变主健康状态，但遗漏释放“已取得的试探位”会把一次失败探测变成持续故障。
- **修复建议：** 探测开始时记录是否取得半开试探位；探测失败、异常或取消时在 `finally` 中释放该位。不要把普通探测失败记作主路由失败；只需保证半开锁不会遗留。增加“半开状态下探测失败后，真实请求仍可重新取得试探位”的回归测试。

- **核实结论：** 已确认。`canAttemptChannel()` 最终调用 `canAttemptCircuit()`，在 open 到期或已有 half-open 状态时设置 `halfOpenInFlight`。`reliability/circuit-breaker.ts` 已有 `releaseCircuitProbe()`，其语义是清除试探位并将断路器重新置为可立即重试的 open 状态，但 `probeChannel()` 的失败路径没有调用它。由于探测失败又刻意不记录主路由结果，失败后既不会清除该位，也不会触发其他状态转换，因此后续请求会持续被 half-open 的占用检查拒绝，直到进程重启或其他路径改变状态。
- **分轮修复方案：** 第 2 轮在探测入口记录本次调用是否取得 half-open 试探位，并在统一的 `finally` 中对失败、异常和取消调用 `releaseCircuitAttempt()`；成功探测继续记录成功结果，不在普通探测失败时写入主路由失败结果。第 2 轮同时补充断路器半开状态下探测失败后可再次取得试探位的回归测试。

### 2. `healthProbe.timeoutMs` 没有约束等待时间，慢/挂起的探测会无限期运行并重叠

- **严重程度：中**
- **位置：** [index.ts](/home/codrdev/review/pi-router/index.ts:5901)、[index.ts](/home/codrdev/review/pi-router/index.ts:5929)、[index.ts](/home/codrdev/review/pi-router/index.ts:6923)、[index.ts](/home/codrdev/review/pi-router/index.ts:6931)、[index.ts](/home/codrdev/review/pi-router/index.ts:6854)
- **问题说明：** 探测将 `timeoutMs` 传给 `forwardToProvider()`，但转发层明确删除 `providerOptions.timeoutMs`（第 5901–5907 行），且探测直接 `for await` 消费流，没有使用 `relayProviderStream()` 的等待超时。若上游永不发出事件，`probeChannel()` 不会结束。定时器仍按 `intervalMs` 触发，因此同一路由可以启动多个未完成探测，消耗连接、内存及 provider 资源。
- **依据：** `probeChannel()` 的探测请求确实设置了 `timeoutMs`（第 6923–6927 行），但实际等待循环没有截止时间（第 6931–6939 行）；`scheduleProbe()` 用固定间隔 `setInterval()` 排期（第 6854–6858 行），没有检查同一路由是否已有探测在运行。转发层删除 timeout 的注释表明它依赖路由 relay 层执行超时，但探测未经过该层。
- **修复建议：** 为探测单独设置可取消的截止时间，并在到期时 abort 上游流；另加按 route key 的 single-flight 标志，直到前次探测结束才启动下一次。测试应覆盖上游不产出事件、超时后资源释放、间隔到期时不重复启动。
- **核实结论：** 已确认。`probeChannel()` 虽然向 `forwardToProvider()` 传入 `healthProbe.timeoutMs`，但 `forwardToProvider()` 构造 provider 选项时明确删除 `providerOptions.timeoutMs`，健康探测也没有经过会调用 `relayProviderStream()` 的请求流转发路径。其 `for await` 循环只有收到事件或流自行结束才会返回，上游不产出事件时没有本地截止条件。`scheduleProbe()` 使用 `setInterval()` 直接启动探测，没有记录运行中的 route key，因此慢探测会与后续周期重叠。
- **分轮修复方案：** 第 2 轮为每个探测创建可取消的 `AbortController`，以 `healthProbe.timeoutMs` 驱动截止计时，并在超时时中止 provider 流、清理计时器和相关注册；超时结果继续只写入探测诊断，不改变主路由健康结果。为 `healthProber` 增加按 route key 的运行中标记，在 `probeChannel()` 的 `finally` 清除，调度器发现同一路由已有探测时跳过本次启动。第 2 轮补充上游不产出事件、超时后资源释放及 interval 到期不重复启动的测试。

### 两项发现的修复顺序

本轮仅完成源码核实和修复设计记录。下一轮先实现半开试探位的统一释放，再实现探测截止时间和 single-flight 调度，并运行对应回归测试；两项都通过后再更新本报告的验证结果。

## 逐项审查摘要

### 架构与设计

路由主体集中在 `index.ts`，文件承担配置加载、模型发现、路由策略、认证解析、流中继、命令/UI、健康探测和测试钩子等多类职责，约 7,250 行。`core/` 已将断路器、失败分类、路由尝试、配额冷却、affinity、路由策略等抽离，边界方向合理，但主入口仍是明显的维护和回归风险集中点。建议后续按运行时/配置、provider 转发、命令 UI、探测与状态逐步拆分，并通过明确接口维持边界。

扩展注册使用 Pi 的 provider、事件、命令 API；会话状态通过 `AsyncLocalStorage` 隔离，路由适配器通过带版本的全局 Symbol 注册，配置持久化通过临时文件加 rename。整体契合扩展运行模型，且会话关闭清理了定时器、adapter 和 allowance store。前述半开位释放和探测截止时间是这套资源管理中发现的具体缺口。

### 正确性与错误处理

正常请求路径有路由 admission、流提交点、错误分类、超时和 failover budget 等保护；配额存储对锁/写失败采用排队和降级处理。审查发现的确定性问题见上方两项。配置加载对 groups 和 quota 有校验，但其他 `RouterConfig` 字段主要依赖 TypeScript 类型，JSON 在运行时并不会受类型约束；对 request、healthProbe、routingPolicy 等字段的值域校验建议补齐，避免异常配置产生意外调度/降级行为。

### 安全

凭证主要从 Pi 的运行时 model registry 解析并按请求转发；日志实现了对象键、常见 header、Bearer、查询参数和赋值形式的脱敏；OpenRouter allowance 适配器固定请求官方地址并禁止重定向。未发现 shell 执行入口或由用户可控值拼接执行命令的代码。配置的 `logDir` 和用户配置目录允许用户指定路径，属于有意的本地配置行为。审查未发现足以确认的路径遍历或凭证写入问题；日志脱敏依赖模式匹配，仍应避免把原始 provider 错误直接新增到其他输出通道。

### 并发与资源

主要状态按 router/session state 隔离；route adapter 的注销回调只会注销当前 adapter；监听器在 session shutdown 时清空；定时器在 shutdown 时清理。allowance refresh 有超时、共享 pending 请求和 abort controller。已确认的探测请求重叠与半开位泄漏见上方发现。配额存储的文件锁采用同步短等待，持锁时会阻塞事件循环；当前锁等待有界（默认约 150ms），但高并发争锁时仍有延迟影响，建议监控实际发生频率再决定是否异步化。

### 可靠性

请求流超时、取消信号、failover 预算、provider 错误分类、Retry-After 和配额冷却构成了较完整的降级路径。初始审查发现健康探测没有复用带超时的 relay 路径，导致探测超时设置未生效；失败时还可能遗留半开状态。两项问题已分别在提交 `8e4fe03` 和 `fa06183` 中修复。allowance 获取采用短超时并在不可用时退回既有排序，属于明确的 best-effort 降级。

### 测试覆盖

现有测试覆盖路由核心、executor、分组配置/路由/上下文、配额冷却与失败场景、allowance、失败分类、配置向导、Pi runtime 集成、原子写入和日志脱敏等关键模块。`tests/quota-routing.test.ts` 已补充半开断路器下探测失败后的释放、挂起探测超时和同路由探测重叠回归测试。收尾阶段已运行完整测试套件，20 个测试文件、434 个测试全部通过。

### 代码质量

多个 core 模块较小且职责清楚；主入口的体量和职责集中是主要可维护性问题。配置类型中存在较多 `any`，尤其是配置校验、Pi runtime 兼容层和 UI 回调边界，降低静态检查对运行时数据的保护能力。存在较多历史变更说明和“FIX”注释，便于追溯但也使关键控制流不易快速理解；可在后续重构时把长期规则归入模块文档和测试名称。

## 总体评价

项目具备较完整的路由、故障分类、配额冷却、会话状态隔离和测试体系，核心设计体现了降级优先和运行时兼容意识。当前最突出的可靠性风险集中在健康探测：探测失败可卡死半开断路器，且挂起的探测不受配置超时约束。其次是入口模块过度集中，增加了变更的理解成本和回归范围。除上述具体发现外，本次静态审查未确认其他高置信度的安全漏洞。

## 最值得先修的前三项

1. **释放探测失败时已取得的 half-open 试探位**，避免一条路由被永久挡住。
2. **让 `healthProbe.timeoutMs` 真正 abort 探测流，并阻止同一路由的探测重叠**，控制挂起任务及资源消耗。
3. **拆分 `index.ts` 的运行时职责并补强运行时配置校验**，降低回归风险；拆分前先以测试锁定探测与 failover 行为。

## 修复记录与最终验证

### 发现 1：健康探测失败永久占用断路器半开试探位

- **修复提交：** `8e4fe03 fix(1): release health probe half-open circuit slot`
- **修复内容：** 探测在成功取得断路器许可后记录 half-open 试探位归属，在统一 `finally` 中对失败、异常和取消调用 `releaseCircuitAttempt()`；成功探测仍记录成功结果，普通探测失败不写入主路由健康和断路器失败结果。
- **回归测试：** 覆盖半开状态下探测失败后释放试探位，以及随后真实请求重新取得试探位并成功关闭断路器。

### 发现 2：`healthProbe.timeoutMs` 未真正约束等待

- **修复提交：** `fa06183 fix(2): enforce health probe timeout and single flight`
- **修复内容：** 探测使用独立 `AbortController` 和本地截止计时，超时时 abort 上游并结束本地事件流；按 route key 维护运行中探测集合，在前次探测结束前跳过重复启动。
- **回归测试：** 覆盖上游不产出事件时按配置超时、abort signal 传播、超时后的状态清理，以及 interval 触发时同一路由不重复启动。

### 收尾验证

- `npm install`：依赖已按锁文件安装，`67` 个包审计通过，报告 `0 vulnerabilities`。
- `npm test`：`20` 个测试文件通过，`434` 个测试通过。测试总耗时约 `1.91s`。
