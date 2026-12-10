# Magpie 自动上下文压缩

Magpie 的 Provider 插件。对话历史超过设定条数时，自动压缩上下文，让长对话继续进行。

支持 OpenAI Responses、Chat Completions 和 Anthropic Messages。

## 安装

在插件目录运行：

```powershell
magpie plugin add "$PWD"
```

## 使用

1. 编辑 [`examples/options.jsonc`](examples/options.jsonc)，填入接口地址、API 密钥和模型 ID。
2. 在 PowerShell 7 或更高版本中，运行下面的命令导入配置。
3. 在 Magpie 中选择模型，例如 `responses-main/coder`。

自用配置见 [`examples/selfuse.jsonc`](examples/selfuse.jsonc)。使用时，将命令中的配置路径换成该文件。

```powershell
$options = Get-Content -Raw -Encoding utf8 examples/options.jsonc |
  ConvertFrom-Json -ErrorAction Stop |
  ConvertTo-Json -Depth 100 -Compress
magpie plugin options magpie-autocompact $options
magpie models
```

修改配置后，重新运行导入命令。

### 图形化配置

也可以在 Magpie 的插件页面中打开“自动上下文压缩配置”，直接用表单编辑，无需手写 JSON：

- 左侧导航分为全局设置、模板、供应商三类，可新建、复制、重命名和删除；重命名模板或供应商时，会同步更新引用它们的 `templates` 和 `summary.provider`。
- 每个字段会显示继承值或默认值，已设置的字段可点“重置”恢复继承。`baseURL` 和 `key` 支持多个条目（fallback / 轮换），密钥默认以密码框显示。
- 模型支持三种方式：自动从上游获取、指定 ID 列表、手动声明别名和元数据。
- 手动声明提供完整表单：别名、上游 ID、显示名称、工具调用/推理/temperature/附件、上下文与输出上限、输入输出模态、四项价格、推理档位（variants）、模型请求头和 options；其他字段可在“完整 JSON”中编辑。
- 点击“补全”或“补全全部”，按 pi catalog 补全模型元数据；也可在底部输入 catalog 模型 ID 直接添加。页面沙箱不能联网，所以数据来自随包发布的离线快照 `page/catalog.js`，需要更新时运行 `npm run update:catalog`。匹配规则与插件运行时一致：先看 `供应商/模型 ID` 前缀，再优先同源 `baseURL` 和官方供应商。默认只补全空白字段，勾选“覆盖已有值”才会改写已有内容；推理档位已有的内容始终保留。
- 校验规则与插件加载时一致；有问题的项会在导航中显示红色计数，存在未解决问题时无法保存。
- “JSON 源码”页可直接编辑完整配置（严格 JSON，不支持注释）。
- 保存后写入插件自己的 options，需要 Magpie 重新加载插件后生效。`Ctrl+S` 同样可以保存。

## 配置

示例默认启用 `responses-main`，其他供应商按需启用。供应商配置放在 `providers` 中；可选的顶层 `global` 对象设置所有供应商共用选项，`templates` 对象定义可复用的配置模板。provider 可通过 `templates: ["模板 ID", ...]` 按顺序引用模板。合并优先级为插件默认值 < `global` < `templates[0]` < `templates[1]` < ... < provider 自身；对象字段递归合并，数组和其他值由高优先级整项替换。`global` 和模板适合放置压缩策略、超时及传输等共用设置；密钥等敏感字段建议只配置在 provider 自身。

常用选项：

- `protocol`：接口类型，可选 `responses`、`chat`、`anthropic`。
- `baseURL`：API 根地址，支持字符串或非空字符串数组；数组用于同供应商多地址 fallback。
- `key` / `apiKey`：同义字段，支持字符串或非空字符串数组；数组用于密钥 fallback 和会话密钥粘性，开启余额显示时汇总去重后的整个密钥池。同时填写时，规范化后的密钥列表及顺序必须一致。
- `http1Only`：设为 `true` 时强制该供应商的上游请求使用 HTTP/1.1，包括模型发现、推理、原生压缩和搜索；默认 `false`，沿用运行时的协议选择。跨供应商摘要遵循目标供应商自己的配置；此项不改变 `protocol` 指定的接口类型，也不影响公共模型目录请求。
- `rejectUnauthorized`：设为 `false` 时跳过 HTTPS 证书校验；默认 `true` 验证证书。仅用于自签名证书的开发环境，生产环境应始终验证证书。
- `icon`：可选的非空供应商图标 URL 或路径，用于 Magpie 界面显示。省略时从 `baseURL` 的站点根目录（不含 `/v1` 等 API 路径；数组取首个地址）获取 `/favicon.ico`，若不是图片则读取首页声明的图标（如 `/logo.svg`）。只缓存验证为图片的成功结果，失败可在重新加载时重试；公开图标探测不携带 API 密钥或自定义请求头。图标最终由 Magpie 客户端加载，客户端也须能访问该 URL。
- `enableWebSocket`：设为 `true` 时向 Magpie 注册 WebSocket 传输支持；默认 `false`，仅支持 Responses 协议。实际传输协议由 Magpie 客户端和上游协商；启用此项不影响现有的 HTTP/SSE 传输。
- `balance`：布尔值，省略时默认 `true`，通过 Magpie 原生 `auth.usage` 在侧栏显示“余额”；设为 `false` 时关闭余额显示。余额单位与范围由上游兼容 billing 接口决定，不保证实际美元。仅用于展示，不参与路由或推理决策，详见下方“余额显示”。
- `enableAlphaSearch`：设为 `true` 时启用 Codex 原生的 `/alpha/search` 端点；默认 `false`，仅支持 Responses 协议。上游须实现原生接口。
- `enableSearch`：设为 `true` 时启用联网搜索支持；默认 `false`，支持 Responses 和 Anthropic Messages 协议。对于 Responses，与 `enableAlphaSearch` 效果相同；对于 Anthropic，声明搜索能力，实际搜索通过工具调用实现。
- `models`：模型列表和别名。省略时尝试从接口获取。
- `responses.enabled`：默认 `true`；设为 `false` 时跳过 Responses 原生 trigger 和 `/responses/compact` 两种压缩方法。仅适用于 Responses 协议。
- `summary.enabled`：默认 `true`；设为 `false` 时跳过摘要阶段。
- `enablePack`：默认 `true`；设为 `false` 时跳过打包阶段。压缩链按 Responses 原生压缩 → Summary → Pack 顺序尝试；所有阶段都禁用或不可用/失败时，请求以 `compaction_failed` 错误结束。
- `maxMessages`：历史超过多少条时压缩。省略或设为 `0` 时不压缩。
- `contextWindowPrompt`：可选的节约上下文提示词，默认关闭。设为 `true` 使用内置提示词，也可填写非空字符串自定义内容，其中所有 `{n}` 会替换为当前供应商的 `maxMessages`。仅在 `maxMessages > 0` 时生效。
- `compactionTargetRatio`：压缩后希望保留的消息数占 `maxMessages` 的比例，大于 `0` 且不超过 `1`，默认 `0.5`。安全边界或必须保留的内容可能使实际结果高于目标。
- `maxRetainedRatio`：可选，大于 `0` 且不超过 `1`。安全切分无法将保留项数降到 `maxMessages` 的此比例时，允许强制压缩、摘要或打包到最后一项，包括当前输入和未完成的工具调用。强制摘要与打包附加继续执行的提示；打包仍保留加密项，无法保证压到此比例。省略此项则不启用强制压缩。
- `compactionNotice`：设为 `true` 时按实际使用的压缩方式及保留消息数显示提示；默认关闭。
- `diagnostics`：设为 `true` 时记录请求结构和压缩诊断，默认关闭。日志写入该供应商的 `stateDir/diagnostics.jsonl`；默认 `stateDir` 为 `~/.local/state/magpie-autocompact/<供应商 ID>`，也可由 `XDG_STATE_HOME` 或 `stateDir` 指定。
- `timeoutMs`：单事件静默超时，默认 `120000` 毫秒（2 分钟）；限制请求到首个上游事件及流式事件之间的等待时间，不限制整个请求总时长。压缩、摘要和推理分别应用其对应 timeout；`0` 表示不限。

### 余额显示

默认通过 Magpie 的原生 `auth.usage` 查询余额，显示为侧栏的“余额”窗口（`aside: true`）；可在图形化配置的“能力”中关闭，或设置 `"balance": false`。该字段只接受布尔值，也可通过全局设置或模板继承。

查询常见 One API / New API 类中转站的 `/v1/dashboard/billing/subscription` 与 `/v1/dashboard/billing/usage` 兼容接口，并兼容站点根路径 `/dashboard/billing/...`（其他 API 子路径相对于 `baseURL` 解析）。余额按 `hard_limit_usd - total_usage / 100` 计算；usage 查询覆盖自 1970-01-01 起的累计用量，不适用于仅提供月度限额或限制查询日期范围的接口。余额单位与范围由上游兼容 billing 接口决定，可能是账户余额或密钥限额；即使字段名包含 `usd`，也不保证实际美元，因此窗口不固定标注币种。上游必须提供这些兼容接口；并非所有支持推理的服务都支持余额查询。部分上游会将无限额度映射为固定大数，且接口不提供无限额度标记，本插件按接口报告值显示，不将其解释为真实钱包金额。

余额查询使用配置中的**首个 `baseURL`**，分别查询规范化、去重后的全部 `key` / `apiKey` 并求和，不尝试备用地址，也不读取或修改推理的 fallback 队列。最多同时查询 4 个密钥，所有查询共享 8 秒超时。全部查询成功时显示“余额”；仅部分成功时显示“余额（部分）”及成功数/总数，不能视为完整总额；全部失败时返回安全错误且不提供余额窗口，不会将未知额度当作 0。它只用于显示，不影响供应商注册、推理或路由，也不会向界面暴露密钥等凭据。

汇总按**不同密钥**计算，不代表不同账户：若多个密钥查询到同一个钱包，余额会重复累加；上游未提供可靠账户标识时无法自动识别这种情况。请确保池内密钥的额度可以相加，且使用相同单位。无限额度映射的大数也会按接口报告值参与汇总。

### 同供应商多地址与密钥 fallback

原有单字符串配置保持兼容，也可在同一 provider 中配置数组：

```json
{
  "baseURL": ["https://primary.example/v1", "https://backup.example/v1"],
  "apiKey": ["replace-with-key-1", "replace-with-key-2"],
  "models": ["your-model-id"]
}
```

- 初始顺序为 `primary + key-1` → `backup + key-1` → `primary + key-2` → `backup + key-2`。始终先耗尽当前 key 下的 URL，再切换 key。
- 每次 URL 失败，将该 URL 移到队尾；当前 key 下所有 URL 都失败，才将 key 移到队尾。成功时不轮换。例如首次在 `backup + key-2` 成功，下一次直接从这一组合开始，而不是重试原来的第一项。
- 队列按供应商隔离，模型发现、正常推理、原生压缩、摘要及原生 alpha 搜索共享该供应商的队列。跨供应商摘要使用目标供应商的队列；客户端通过本插件 HTTP fetch 转发的请求才适用，不额外实现 WebSocket 连接重试。
- 网络异常或非 2xx HTTP 响应触发 fallback；单个 HTTP 请求最多尝试去重后的 URL 数 × key 数，每个组合最多一次。全部失败时透传最后的 HTTP 错误；最后一次为网络异常时，返回现有的安全传输错误。客户端取消或请求级静默超时终止整个请求，不继续切换。
- 收到 2xx 响应后不检查正文来决定 fallback，不因 JSON 错误字段、SSE 错误事件、流中断或不完整响应而重发请求，避免重复输出。
- 全局 fallback 队列只保存在内存中，插件重载后按配置顺序重新开始；已建立的会话密钥绑定另行持久化，见下节。Magpie 的模型地址及账号密钥仍使用配置第一项，不随 fallback 改写。会话和压缩缓存以整个地址/密钥池的摘要隔离，调整池配置会使用新的状态命名空间；密钥原文不写入会话状态或诊断日志。

数组中的地址和密钥应属于可互换的同一服务，能够访问相同模型、服务端响应/会话及加密上下文；不要将不同租户拼成一个池。网络断开或 5xx 并不能保证上游未执行请求，fallback 可能导致重复执行或计费，尤其要谨慎使用会产生副作用的会话管理接口。

### 会话密钥粘性

默认启用，无需额外配置。识别为同一会话的请求优先使用该会话上次收到成功 HTTP 响应的密钥，不会因为其他会话、模型发现等请求改变了共享密钥队列而换 key。绑定 key 不可用时，仍先尝试其全部 URL，再切换到其他 key；新的组合返回成功 HTTP 响应后更新会话绑定。不做按会话轮询分配，新会话仍从供应商当前 fallback 顺序开始。

- 绑定以现有会话标识或已跟踪的 Responses 响应链为范围。可传请求头 `session-id` / `session_id` / `x-session-id`，或请求体 `session_id` / `metadata.session_id`；现有 thread / conversation / `prompt_cache_key` 标识也参与会话识别，并按模型隔离。没有可靠标识的独立请求不会因内容相似而共享绑定。
- 同一供应商的会话推理及内部压缩使用同一绑定；跨供应商摘要不会继承来源供应商的 key 绑定。多密钥池的压缩前缀缓存同时隔离会话及绑定密钥；无会话标识、无可跟踪响应链的独立请求不会跨请求复用这类缓存，单密钥行为不变。
- **切换 key 时自动更换上游 sessionId**：在向新 key 发送第一次请求前生成新的随机 ID；同一 key 仅切换 URL 时不更换。请求头和请求体中的现有 session / thread / `prompt_cache_key` 标识统一映射到新 ID，并移除旧的 `x-codex-turn-state`，客户端会话标识不变。
- 新 key 返回成功 HTTP 响应后，密钥摘要与新 sessionId 一起持久化，后续请求及重启后继续沿用；全部候选失败不覆盖之前成功的绑定。收到 HTTP 2xx 即视为路由成功，不要求 SSE 推理最终完成。已有 `stateful.maxRequests` 的会话轮换仍生效，换 key 后按新会话重新计数。
- 绑定不保存密钥原文；地址/密钥池配置变更会隔离旧绑定。没有会话上下文的模型发现等请求不会添加生成的会话 ID，跨供应商摘要不继承来源会话 ID。
- 粘性不固定 URL，也不阻止失败回退。新 sessionId 不等于服务端会话迁移：不会重写旧 `previous_response_id`、Responses `conversation` 引用或加密内容；若它们不支持跨 key 使用，上游仍可能拒绝请求，不能依赖粘性实现跨账户会话恢复。

### 响应和上下文行为

流式请求在压缩或摘要上游产生进度事件时会收到空 delta 保活；空 delta 不延长上游事件超时。连续的空文本消息会在计数和转发前移除，不占用 `maxMessages`。

正常推理响应不由插件校验完整性：HTTP fallback 耗尽后的上游错误、缺字段响应和未带终止事件的正常流结束会继续透传；无需改写会话引用或附加提示的内容保持原样。只有足以恢复会话的响应才写入会话状态；内部压缩与摘要结果仍须通过校验，避免用不完整结果替换历史。已开始读取响应正文后的真实连接异常和静默超时仍会中断请求。

例如，在供应商配置中添加：

```json
"maxMessages": 80,
"contextWindowPrompt": "当前自动压缩窗口为 {n} 条消息（工具调用和结果也计数）。超过窗口后历史会自动压缩，请减少工具调用轮次，尽量批量调用工具。"
```

提示词追加到正常推理请求的系统提示中，保留原有内容：Responses 使用 `instructions`，Chat Completions 使用 `system` 消息，Anthropic 使用 `system` 字段。注入在消息计数和压缩之后进行，不占 `maxMessages` 预算，不写入本地历史或压缩缓存，也不注入内部压缩、摘要或搜索请求；重放历史和恢复会话不会累计重复提示。

更多选项见[配置示例中的注释](examples/options.jsonc)。

压缩依次尝试原生 trigger、`/responses/compact`、`summary` 和 `pack`；非 Responses 协议只尝试后两者。

- `summary`：未指定 `summary.provider` 或引用自身时，加密历史（包括已有压缩前缀）以原生输入发送给同一供应商，不把密文塞进 JSON 文本。摘要模型仍须支持这些输入；其他供应商不能解读绑定在原供应商上的加密内容。跨供应商摘要命中加密缓存时，可使用客户端重放的原始明文历史。
- `pack`：只合并历史中相邻的明文内容；加密、签名及其他不透明项原样保留，位置不变，不跨越它们合并。跨越不透明项的工具调用批次也保持原样。支持的媒体仍作为原生内容块传递；仅靠打包不能保证减少 token，也可能无法降到消息数上限，此时明确返回压缩失败。

两者均支持复用已压缩的历史前缀；同供应商摘要和打包无需为了加密前缀重新处理原始历史。前缀缓存持久化于 `stateDir`，并按供应商、凭据、模型及相关配置隔离。

诊断日志按 JSON Lines 记录请求 ID、会话标识的哈希、输入项类型、角色、文本长度和是否为空、缓存命中的前缀长度、压缩前后项数及推理结果状态；不记录消息正文、工具参数、媒体内容、请求头或密钥。每个输入列表最多记录前 2000 项，其余数量写在 `omitted`。日志会持续追加，排查后可关闭 `diagnostics` 并按需删除该日志文件。

配置文件带有注释，请用上面的命令解析后导入。不要将真实密钥提交到版本库。

## 开发

需要 Node.js 22.13 或更高版本。

```sh
npm test
```

安装 Magpie 后，可运行集成测试：

```sh
npm run test:integration
# 仅验证同供应商多地址/密钥 fallback（真实 Magpie + Bun）
npm run test:integration -- --fallback-only
```

## LICENSE

本项目使用 MIT License，详见 [`LICENSE`](LICENSE)。

## 致谢

感谢 Magpie 项目及所有为本项目提供反馈和贡献的使用者与维护者。
