# 开发文档

## 环境要求

- Node.js 22.15+ 与 pnpm。
- 从 npm 安装 `wafer-ts`（0.3.0）和 `codexrequest-node`（0.1.1）。`pnpm-workspace.yaml` 允许 `esbuild`、`@parcel/watcher` 与 `codexrequest-node` 的构建脚本。后者优先使用包内原生二进制，缺少当前平台二进制时需要 Rust/Cargo 与 C/C++ 工具链构建。
- Magpie 使用 Bun 1.4.5+ 宿主直接加载 `src/autocompact.provider.ts`。
- 配置页前端是用 Vue 3 + shadcn-vue（`new-york-v4` 配方的 render 函数移植）+ Tailwind CSS v4 + vue-echarts 编写的单页应用，源码在 `src/page/editor/`，纯逻辑在 `src/page/logic.ts`。仓库不提交 `page/editor/` 构建产物：发布包在 CI 中执行 `build:page` 生成预构建产物并内置，页面服务在源哈希一致时直接使用；从仓库/GitHub 或本地源码安装没有预构建时，在首次请求时运行时构建（Magpie 的 Bun 宿主用 `Bun.build`，Node 宿主回退到 `esbuild`），`logic.js`、`checkin-cron.js`、`service-bridge.js` 由 `src/page/*.ts` 去类型；运行时构建失败则回退已有预构建。构建依赖 `@lucide/vue`、`class-variance-authority`、`clsx`、`echarts`、`esbuild`、`reka-ui`、`tailwind-merge`、`vue`、`vue-echarts` 声明在 `dependencies` 中供源码安装使用，发布打包前由 `strip:page-build-deps` 剥离；`tailwindcss` 与 `@tailwindcss/cli` 在 `devDependencies` 中，供 `build:page` 将 `src/page/editor/styles.css` 编译为已提交的 `page/style.css`。
- 配置页编辑器打包为经典脚本 IIFE（`<script src="editor/app.js" defer>`），不使用 `type="module"`：Magpie 在沙箱 iframe（不透明源）中加载配置页，而静态资源不返回 CORS 头，模块脚本会被拦截。
- 静态启动页、离线模型目录与配置页资源位于 `page/`。
- 列表和卡片共用 `providers`、`templates` 的键顺序。若 JavaScript 的整数键枚举规则改变了排序，编辑器用顶层 `pageEntryOrder.providers` 或 `pageEntryOrder.templates` 字符串数组记录显示顺序。服务端在配置目录下的 `page-layout.json` 中分别保存供应商与模板的布局，默认均为列表。切换布局时编辑器调用 `/api/config/layout`，不改变业务配置版本，也不参与配置导入导出。

本地安装：

```sh
git clone https://github.com/originalFactor/magpie-advanced-provider.git
Set-Location magpie-advanced-provider
pnpm install --frozen-lockfile
magpie plugin add "$PWD"
```

更新源码后重新加载插件并重开配置页。插件会自动替换协议版本不同的受管服务。协议版本相同时，修改服务或配置页源码后需手动重启服务。依赖锁文件变化时先运行 `pnpm install --frozen-lockfile`。本地路径安装时，Magpie 按目录名识别插件。

## 用 Vite 开发配置页

在仓库根目录运行 `pnpm install --frozen-lockfile`，然后运行 `pnpm dev`。浏览器打开终端打印的地址（默认 `http://127.0.0.1:5173/`）。Vite 直接加载 TypeScript 源码，修改脚本会刷新页面，Tailwind CSS 支持热更新。

开发命令在随机回环端口启动独立的配置服务，Vite 转发页面 API 和预设请求。开发配置保存在 `$XDG_CONFIG_HOME/advanced-provider-dev/`（默认 `~/.config/advanced-provider-dev/`），重启后保留。修改服务端源码后用 Ctrl+C 停止并重新运行 `pnpm dev`。在 Magpie 中验证宿主交互时仍使用插件配置页。

## 常用命令

```sh
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm test
npm pack
```

- `npm run build:page` 在 `page/editor/` 生成预构建产物（esbuild + 去类型）与 `manifest.json` 源哈希，并用 Tailwind CSS v4 把 `src/page/editor/styles.css` 编译为 `page/style.css`；`page/editor/` 不提交到仓库，`page/style.css` 随仓库提交。预构建存在时页面服务校验源哈希，一致才直接使用，否则重新构建并在失败时回退预构建。
- `npm run strip:page-build-deps` 在发布打包前从 `package.json` 的 `dependencies` 中移除 `@lucide/vue`、`class-variance-authority`、`clsx`、`echarts`、`esbuild`、`reka-ui`、`tailwind-merge`、`vue`、`vue-echarts`；发布包自带预构建产物与 `page/style.css`，安装后不需要这些依赖。
- 从仓库安装（本地路径或 GitHub spec）会安装 `dependencies` 中的构建依赖，页面服务在首次请求时构建并缓存：Bun 宿主用 `Bun.build`，Node 宿主回退 `esbuild`；无需本机安装 Bun。
- `npm run update:catalog` 更新离线模型目录。
- `npm run test:integration` 需要已安装 Magpie。
  - `--images-only`：同一供应商的生图与文本模型。
  - `--fallback-only`：多地址与密钥 fallback。
  - `--checkin-only`：供应商签到。
- 推送代码时，[Build & Deploy](https://github.com/originalFactor/magpie-advanced-provider/actions/workflows/build-deploy.yml) 安装 pnpm 依赖、检查类型、测试、执行 `build:page` 生成预构建产物、`strip:page-build-deps` 剥离构建依赖后打包。推送与 `package.json` 版本一致的标签后发布到 npm。

## 配置文件

- 业务配置：`$XDG_CONFIG_HOME/advanced-provider/options.json`，未设置时为 `~/.config/advanced-provider/options.json`。
- 连接信息：`service.json`，含端口与私有令牌，关闭服务时清理。
- 会话状态：`~/.local/state/magpie-autocompact/<供应商 ID>`，可用 `XDG_STATE_HOME` 指定状态根目录。旧配置中的自定义路径继续用于读取和保存已有会话及签到凭据。
- 顶层 `version` 记录配置迁移版本。启动时服务持有目录锁，按 `src/lib/config-migration.ts` 将无版本或版本 0–2 的配置迁移至版本 3，校验后原子替换 `options.json`。版本过高、字段冲突或校验失败时停止启动并保留原文件。服务停止时可在项目目录运行 `pnpm run migrate:config` 单独执行同一迁移。
- 旧 `global.telegramAccounts` 和 `global.takeoverRouting` 移至顶层，其余字段移至 `defaultTemplate`。随后将默认模板、命名模板和供应商的 `catalogCacheHours` 合并到顶层，多处值不同视为迁移冲突。旧版 `enableAlphaSearch` 合并至 `enableSearch`，按供应商保留两个开关分别继承后取并集的结果。默认模板固定在“模板”页首位，命名模板的名称、引用和显示顺序独立管理。
- 合并顺序：内置默认值 < `defaultTemplate` < 依次引用的 `templates` < 供应商自身配置。对象字段递归合并，数组和其他值整项替换。
- Pi 目录缓存周期仅在“全局设置”中配置，写入顶层。模型列表与余额的缓存周期在默认模板、命名模板和供应商配置中设置。上游模型列表 `modelCacheHours`、Pi 目录 `catalogCacheHours` 均默认 24 小时，取整数 0–8760。余额 `balanceCacheMinutes` 默认 30 分钟，取整数 0–525600。0 关闭对应的成功结果缓存。
- 服务将三类成功快照和写入时间保存在配置目录下的 `request-history/requests.sqlite`（`provider_cache` 表）。模型列表和余额按供应商、账号、上游地址及凭据隔离，余额还区分查询方式和余额凭据。Pi 目录在同一服务内共享。重启或保存配置后按需读取匹配的快照，使用当前 TTL 判断是否过期。
- 普通查询首次未命中时等待上游响应。命中过期快照时立即返回旧值，同时在后台查询并原子替换成功快照。同一项的并发刷新合并。仅时间流逝不会触发网络请求。刷新失败保留最近一次成功值。数据库不可用时使用内存缓存。
- 三类查询连续失败后按 1、2、4、8、16、30 分钟退避，最长 30 分钟。退避期内普通查询返回上次成功值。缺少成功值时余额和模型列表返回最近的错误，Pi 目录降级为空目录。退避结束后由下次查询重试，成功后重置。退避状态仅在内存中保存，TTL 为 0 时仍生效。配置页的概览活跃刷新、手动刷新余额、模型列表“立即刷新”和接管目录刷新绕过 TTL 与退避，等待刷新结果。
- 注册时同时查询缺失的模型列表和 Pi 目录，模型发现共享 12 秒时限。池内先走回退队列，再用最多 8 路并发查询其余 key，每个 key 按地址顺序尝试。接管路由页获取目录时同时刷新 Pi 元数据。编辑器手动补全仍使用离线快照。
- 概览接口直接返回本地历史、签到状态及余额快照。可见概览首次加载、恢复可见、每 30 秒轮询和单账号刷新都直接请求余额，最多并发查询 4 个账号。概览的 `overviewRange` 与列表布局共用 `page-layout.json` 和 `/api/config/layout`。默认 `30d`，`24h` 显示至当前半小时的 48 个点，`7d` 和 `30d` 按本地自然日聚合。切换范围仅保存偏好并重新绘图，手动签到后只刷新对应账号的余额。

**页面是可信管理入口，无独立登录密码。** 能打开页面或 Magpie Web 代理页面的用户可读取密钥、配置签到代码。请限制宿主与代理页面的访问权限。

## 服务

编辑器与内部 API 由独立进程提供，默认只监听 `127.0.0.1:37461`。直接访问页面无需 Magpie；Magpie Web 经宿主临时页面端口转发到同一服务。

自动启动的服务由插件宿主管理：插件宿主加载后持有连接租约，插件重载或切换配置页时新宿主沿用已在运行的服务（令牌与注册版本不变，进行中的推理流和签到不中断）；只有服务版本不匹配时才请求重启替换。最后一个租约关闭后等待 10 秒空闲宽限期，仍无新租约（例如插件停用、网关退出）即自动关闭服务。

需要跨宿主持续运行或关闭 Magpie 后继续后台签到时，手动启动独立服务。停止或重启机器后不补签。服务控制命令在插件安装目录运行：

```sh
npm run service                    # 前台启动，默认 37461
npm run service -- --port=37462     # 指定端口
npm run service -- --stop           # 停止当前用户服务
```

端口冲突时，先停止原服务，再在 Magpie 插件 options 中仅设置 `{"pagePort":37462}`，重新加载插件并重开配置页。手动启动端口需与 `pagePort` 一致。接受 1–65535 的整数或十进制整数字符串，无效 options 使用 37461。

其余服务细节：

- 服务已在其他端口运行时报错，不会启动第二个服务。
- 导入 JSON 中的顶层 `pagePort` 会被移除，不写入私有业务配置。
- 其他程序占用端口、服务版本不匹配或启动失败会明确报错，不退回进程内供应商。
- 内部服务协议为 v18。升级独立服务时，先在旧版目录停止服务，再从新版目录启动。

## 配置参考

完整字段见 [`examples/options.jsonc`](../examples/options.jsonc) 的注释。

### 常用选项

| 选项 | 说明 |
| --- | --- |
| `enableSearch` | “基本”页的通用搜索，默认关闭。Responses 使用原生 `/alpha/search`，Anthropic 使用工具搜索。开启后插件向 Magpie 注册 `searches: true`；Responses 原生搜索需要宿主转发 `POST /alpha/search`，当前本机 Magpie 集成测试中宿主已注册搜索能力但未转发该请求 |
| `useCodexHeaders` | “基本”页的“使用 Codex 风格的请求”，默认关闭。在协议转换前生成 Codex CLI 请求头和 Responses 客户端身份、轮次元数据及缓存键，保留上游认证 |
| `stripSubagent` | “基本”页的“剥离子代理特征”，默认关闭。清理请求头、正文和消息里的 Codex 子代理标记，将子线程映射到独立的上游会话，可与 `useCodexHeaders` 分别启用 |
| `enableWebSocket` | “基本”页的 WebSocket 传输，仅用于 Responses，默认关闭 |
| `modelCacheHours` | 上游模型列表缓存有效期，默认 24 小时 |
| `catalogCacheHours` | 仅限顶层，所有供应商共用的 Pi 模型目录缓存有效期，默认 24 小时 |
| `requestHistoryHours` | 仅限顶层，请求详情的滚动保留时长，默认 1 小时，整数 1–8760；在“全局设置”中配置 |
| `balanceCacheMinutes` | 余额缓存有效期，默认 30 分钟 |
| `diagnostics` | “高级”页的诊断日志，默认关闭。插件启动的服务写入 Magpie 日志（`magpie log -f`），手动启动的独立服务仅写入 stderr。按请求编号查看缓存命中、压缩结果、推理状态和耗时 |
| `enableImageReadTool` | “高级”页的图片处理选项，将用户粘贴或上传的图片作为 `view_image` 工具结果发送，默认关闭。上游需支持在工具结果中接收图片 |
| `balanceUseWafer` | 通过 wafer-ts 查询余额，默认关闭 |

### 完整选项

| 选项 | 说明 |
| --- | --- |
| `key[].protocols` | 在单账号或账号池对象中选择一个或多个上游协议，支持 `responses`、`anthropic` 和 `chat` |
| `baseURL` | API 根地址，单个或数组 |
| `key` | 密钥、账号对象或密钥池；`apiKey` 为兼容别名 |
| `balance` | 预设、自定义查询或 `false`，兼容旧字符串及布尔值 |
| `balance_key` | 账号级余额查询凭据 |
| `checkin` | 签到配置；12ZX 的 `targetBalance` 指定维持的公益站余额（$），按差额兑换，省略则兑换全部可用算力；配置公益站 `balance_key` 后每次执行自动续期余额 24 小时 |
| `checkinCron` | 服务自动签到 Cron，默认 `5 0 * * *` |
| `models` | 模型列表与别名；`models.keys` 指定可用账号 |
| `compactionMode` | 消息超限后选择 `responses`（仅 Responses）、`model`、`pack` 中的一项或多项。单项可填字符串，多项填数组，`off` 关闭。默认启用所有适用方式 |
| `maxMessages` | 超过该消息数时压缩，`0` 或省略关闭消息数限制 |
| `messageLimitFormat` | 可选的消息压缩格式，支持 `line` 和 `dialogue`。配置页仅在已有该设置时显示 |
| `sessionRotationFormat` | `off` 或省略时仅轮换会话 ID，`dialogue` 重建短对话，`newSession` 总结后开启新会话。兼容 `line` 单行摘要 |
| `sessionRotationNotice` | 轮换时向客户端显示「会话 ID 已轮换。」，默认关闭 |
| `maxRequests` | 每个上游 session ID 的模型调用次数上限，`0` 或省略关闭轮换；支持 `[最小, 最大]` 整数范围按代随机抽取 |
| `postCompactionInput` | `true` 发送「继续」，非空字符串按原文发送，`false` 或省略关闭 |
| `postCompactionEvents` | 非空且无重复项的数组，可选 `"compaction"` 和 `"sessionRotation"`，默认 `["compaction"]` |
| `contextWindowPrompt` | 节约上下文提示词，`{n}` 替换为 `maxMessages` |
| `compactionTargetRatio` | 压缩目标比例，范围 `(0, 1]`，默认 `0.5` |
| `maxRetainedRatio` | 强制压缩阈值，范围 `(0, 1]`，省略时关闭 |
| `compactionNotice` | 按压缩方式与保留消息数显示提示，默认关闭 |
| `compactionTimeoutMs` | 原生压缩和模型摘要共用的单次尝试静默超时，默认 25000 毫秒。可填至少 100 的整数，0 关闭此层超时 |
| `summary.useCurrentModel` | `true` 使用本次请求模型，优先于继承的 `summary.provider` 和 `summary.model`。`false` 选择其他模型 |
| `summary.provider` / `summary.model` | 供应商 ID 与模型别名或 ID。当前供应商可只填模型，其他供应商可默认用首个配置模型 |
| `enableSearch` | “基本”页的通用搜索，默认关闭。Responses 使用原生 `/alpha/search`，Anthropic 使用工具搜索 |
| `enableImageReadTool` | 将用户图片转为 `view_image` 工具结果，默认 `false`，支持三种协议 |
| `useCodexHeaders` | 使用 Codex 风格的请求，默认 `false`。对 Responses、Chat Completions 和 Anthropic Messages 的推理请求生效，摘要使用目标供应商的配置 |
| `stripSubagent` | 剥离子代理特征，默认 `false`。独立于 `useCodexHeaders`，按供应商、凭据和子线程隔离上游会话 |
| `http1Only` | 强制上游使用 HTTP/1.1，默认 `false` |
| `proxy` | 供应商代理对象，`mode` 为 `direct`、`system`（默认）、`magpie` 或 `custom`；`custom` 需填写 HTTP(S) 地址 `url`，支持 URL 用户名密码。默认模板与命名模板可继承，覆盖该供应商的 HTTP、WebSocket、Codex TLS、推理、压缩、图片、搜索、模型列表、余额和签到 |
| `useCodexTls` | 使用 `codexrequest-node` 的 Codex rustls/AWS-LC TLS 配置，默认 `false`。覆盖供应商 HTTP 请求、余额与签到 `ctx.fetch` 及 WSS 握手；摘要使用目标供应商的配置 |
| `rejectUnauthorized` | HTTPS 证书校验，默认 `true` |
| `timeoutMs` | 请求级静默超时，默认 `120000` 毫秒；`0` 关闭 |
| `retry` | 上游瞬时失败重试 |
| `headers` | 固定上游请求头；默认模板 < 引用模板 < 供应商按名称覆盖 |
| `diagnostics` | 默认关闭；输出请求结构与耗时，不记录正文或凭据 |

- 「高级」中的「诊断日志」默认关闭。手动启动的独立服务只向标准错误（stderr）写入诊断日志，即使插件随后连接也保持原输出位置。插件启动的托管服务通过 `magpie log --path` 定位应用日志，使用 `magpie log -f` 实时查看。定位或写入失败时回退到 stderr，一分钟后重试。每个事件占一行，按短请求编号关联同一次请求的缓存命中、上下文条数、压缩方式、推理结果、失败原因和耗时。日志省略正文、会话标识和凭据。
- 在「高级」中开启「将用户图片转为工具结果」后，插件在发送推理请求前为用户消息中的每张图片生成一对 `view_image` 调用和结果。调用参数 `path` 取自宿主的 `<image path="…">` 标记，缺省时用 `image-1`、`image-2` 等编号。结果直接使用请求中的图片数据。接管路由按最终选中的供应商配置和协议转换。
- `responses` 与 `chat` 供应商可提供生图模型：将 `modalities.output` 设为 `["image"]`，再在 Magpie「设置 → 模型 → 生图模型」选择。
- 两项开关按候选供应商在请求 IR 上执行，先剥离，再补全身份，最后由协议编码器投影。独立转发、跨协议转换和接管路由共用这一步。候选失败后沿用原始请求和公开历史，下一家供应商单独应用自己的配置。
- `stripSubagent` 同时识别正文中会话与线程 ID 不同、嵌套的 `/root/…` 路径和 `agent_message`，清理父级、分叉、Guardian 与粘性路由信息。将代理消息转换为普通用户消息，保留通知内容，移除子代理名册及带 `multi_agent.*` 标记的开发者提示。单独出现的通知和提示不会触发主会话换号。
- `stripSubagent` 识别 `x-openai-subagent`、`x-codex-parent-thread-id`、`x-openai-memgen-request`、`x-codex-guardian` 及 `client_metadata` 和轮次元数据中的子代理标记。开启后移除这些头、父线程和父轮次信息及旧的 `x-codex-turn-state`，同步映射会话、线程、请求 ID、窗口和已有的 `prompt_cache_key`。HTTP 请求与 WebSocket 帧使用相同的映射。普通主会话保持原样。
- 同一上游身份下，子线程 ID 稳定映射为新的 UUID，重启后沿用，换密钥和会话轮换仍按原规则执行。缺少线程标识时使用会话标识，两者都缺失时为本次请求生成 UUID。Magpie 默认过滤部分客户端请求头，只有头部携带子代理信息时，需在宿主供应商的 `PassHeaders` 中放行 `x-openai-subagent`、`x-codex-parent-thread-id`、`session-id` 和 `thread-id`。
- `useCodexHeaders` 在 Responses 投影中设置 `store:false`，补齐 `tool_choice:"auto"`、`reasoning.encrypted_content` 和 `prompt_cache_key`，将顶层指令移入首部 developer 消息。保留显式工具选择、自定义缓存键、流式模式与原生历史引用。扁平 `client_metadata` 携带安装、来源、会话、线程、窗口及轮次身份，内层 `x-codex-turn-metadata` 使用 ASCII JSON 字符串。头部版本移除 `tool_namespaces_info`。Chat 和 Anthropic 由各自编码器选择支持的字段。
- `useCodexHeaders` 关闭或省略时，按网关策略透传已有请求头。仅凭 Codex User-Agent 或 `client_metadata` 不会生成额外请求头。会话轮换和 `stripSubagent` 保留各自的身份映射规则。
- `useCodexHeaders` 开启后，推理请求覆盖 `originator`、`User-Agent`、会话、线程、窗口、轮次元数据、流字段排除头和内容协商头。沿用上游映射后的会话与线程，缺少身份时生成 UUID，`x-client-request-id` 等于 `thread-id`。HTTP 按 `stream` 选择 SSE 或 JSON，仅 WebSocket 握手设置 `OpenAI-Beta: responses_websockets=2026-02-06` 和计时头。保留供应商认证。模型发现、原生搜索、图片接口和余额查询沿用原请求头策略。
- `enableWebSocket` 仅用于 `responses` 上游，默认 `false`。开启后，该上游所有 `POST …/responses` 请求（推理、原生压缩 `compaction_trigger`、指向该供应商的摘要）都通过 Responses WebSocket 发送，每个请求对应一个 `response.create` 文本帧；`/responses/compact`、conversations、响应查询和模型发现继续走 HTTP。
  - 连接按目标 URL、凭据与 `session-id` 分组复用：请求收到终止事件后连接回到空闲池，同一会话的下一轮复用它以保留上游连接内的 `previous_response_id` 状态；并发请求各自建连。空闲 5 分钟或存在 55 分钟后关闭，中途取消的连接直接关闭。
  - 重试与回退：在任何响应事件之前到达的 `error` 事件按其 `status`（缺省时按 `error.code`/`type`）映射为 HTTP 状态，与 HTTP 错误一样参与 `retry` 的原地重试和 key 池切换；握手失败（超时 30 秒、非 101、代理或 TLS 错误）时同一次尝试改走 HTTP，并记录 `WEBSOCKET_UNAVAILABLE` 失败。握手返回 200、404、405、426 或 501 时持久化“不支持”标记；其他故障使该连接组在随后 60 秒内直接走 HTTP。复用的连接在首个事件前断开时自动换新连接重发一次。新连接在首事件前断开时回退 HTTP，并记录“不支持”。
  - 供应商“基本”页的“暂不支持的能力”仅列出实际请求触发的失败标记。WebSocket、`compaction_trigger` 和 `/responses/compact` 共用 60 秒 TTL，按实际 URL 和认证身份隔离，原生压缩还按实际模型 ID 隔离。原生压缩明确被拒绝或完成后缺少有效加密压缩内容时记录失败。标记保存在供应商状态目录的 `capabilities/<供应商 ID>/` 中，重启保留剩余有效期。命中后直接走 HTTP 或下一种压缩方式，跳过时不续期。到期或手动移除后由下一次实际请求重试。成功结果不记录，旧版支持标记自动忽略。刷新和到期均不发起上游请求。
  - 原生压缩在收到有效的加密压缩结果后记录“支持”。HTTP 404、405、501，以及 HTTP 400/422 或流内明确拒绝压缩能力的错误记录“不支持”；上游声明压缩完成却返回空的加密压缩结果时也记录“不支持”。鉴权失败、限流、超时、取消和临时服务故障保留原有回退与重试行为。
  - 握手遵循 `rejectUnauthorized` 和供应商的 `proxy` 设置，以 HTTP CONNECT 穿过代理。`stream: false` 请求读到终止事件后返回其中的 response JSON。
  - 宿主侧下游 WebSocket 经 `auth.loader.webSocket` 暴露，服务端在 `/internal/providers/<id>/accounts/<keyId>/v1/responses` 接受升级。
- 模型列表和推理请求始终跳过 wafer-ts。余额查询默认关闭 wafer-ts，可在默认模板、引用模板或供应商中设置 `balanceUseWafer: true` 开启。开启后的余额查询和默认的签到请求通过 `wafer-ts` 的 `withWaf` 自动处理 ACW、阿里云 WAF、Baxia 与 Cloudflare 挑战。阿里云 WAF 验证码由纯 JavaScript 求解器在本地 `happy-dom` 仿真环境中处理，无需浏览器；完成后缓存同源 WAF Cookie 并重放原请求。求解请求使用内置的 Windows 桌面 Chrome UA 随机列表，沿用供应商的代理选择。Cloudflare 求解需要可选依赖 `patchright` 与 Chromium。
- `retry` 字段：`sameKeyRetries`、`maxRetries`、`pool.sameKeyRetries`、`pool.switchKeyRetries`、`initialDelayMs`（默认 `500`）、`maxDelayMs`（默认 `30000`）。
- 直接请求按默认模板、引用模板声明顺序和供应商逐层应用 `headers`，同名请求头忽略大小写，后者覆盖前者。经过 wafer-ts 时忽略固定请求头和 `checkin.headers`，保留协议要求的请求头、认证、会话 Cookie 和脚本或预设显式传入的请求头。
- `enableWebSocket` 开启后，该上游所有 `POST …/responses` 请求（推理、原生压缩 `compaction_trigger`、指向该供应商的摘要）都通过 Responses WebSocket 发送，每个请求对应一个 `response.create` 文本帧；`/responses/compact`、conversations、响应查询和模型发现继续走 HTTP。
- `diagnostics` 开启后，每个事件占一行，按短请求编号关联同一次请求的缓存命中、上下文条数、压缩方式、推理结果、失败原因和耗时；日志省略正文、会话标识和凭据。
- `enableImageReadTool` 开启后，插件在发送推理请求前为用户消息中的每张图片生成一对 `view_image` 调用和结果，接管路由按最终选中的供应商配置和协议转换。

## 配置迁移与导入导出

- 配置文件顶层的 `version` 当前为 `3`。服务启动时将无版本配置视为版本 0，把 `global` 中的 `telegramAccounts`、`takeoverRouting` 和 `catalogCacheHours` 移到顶层，其余设置移入 `defaultTemplate`。旧模板和供应商中的 `catalogCacheHours` 也会移到顶层。若多处值不同，服务会保留原文件并停止启动，请先统一这些值。旧版 Alpha 搜索并入通用搜索，保留各供应商原有的搜索启用状态。校验通过后自动写回。导入旧文件时先迁移为草稿，点击“保存”后生效。
- 从旧版本升级：复制旧配置页“JSON 源码”的完整 JSON，或运行 `magpie plugin options <旧插件名>`，输出保存到私有目录；更新插件后在“导入/导出”页粘贴备份 JSON 或选择文件，点击“载入草稿”后保存；将 Magpie 插件 options 清理为 `{}`，重新加载插件、刷新模型；删除不再使用的旧 Magpie 账号及导出文件。旧版插件名可能是 `magpie-autocompact`，可用 `magpie plugin list` 核对。
- 导入导出：Telegram 账号的应用凭据、账号 ID 和登录会话随配置导入和导出，服务自动迁移已配置账号的旧会话。需要保护 API key、Telegram 登录会话等配置凭据时，在“导入/导出”页填写备份密码，点击“生成 JSON”后复制输出或下载文件；配置将使用 AES-256-GCM 加密，导入时使用相同密码。Magpie 限制文件操作时可直接使用文本框，剪贴板权限受限时可手动复制。
- “供应商”和“模板”页支持列表、卡片两种布局，服务端分别自动保存布局选择。拖动条目左侧的手柄，或聚焦手柄后使用方向键调整顺序，点击“保存”提交。供应商定义顺序会影响未指定优先级的路由顺序；模板的应用顺序由各供应商的“引用模板”决定。整数型名称的显示顺序由配置页按需写入 `pageEntryOrder`。
- 不启动 Magpie 时，安装 Bun 后运行 `npm install && npm run service`，再访问 `http://127.0.0.1:37461/`。

## 余额查询

| `balance` | 行为 |
| --- | --- |
| `openai` | 查 OpenAI 兼容 billing 接口；未填 `balance_key` 时用账号 API key |
| `deepseek` | 去掉首个 `baseURL` 末尾的 `/v1`，保留代理前缀。查询 `GET user/balance`，读取 `balance_infos` 中 `currency` 为 `USD` 的 `total_balance`，缺少 USD 时报告查询失败。Bearer 认证优先用 `balance_key`，留空用账号 API key |
| `sub2api` | 查 `GET usage` 的 `remaining`；未填 `balance_key` 时用账号 API key |
| `newapi` | 用 `balance_key` 中的系统访问令牌查 `/api/user/self`，余额为 `quota / 500000` 美元 |
| `anyrouter` | 先获取动态 Cookie，再查 `/api/user/self` |
| `none` | 不查询 |

- 旧配置 `true` 等同 `"openai"`，`false` 等同 `"none"`。
- NewAPI / AnyRouter 必须填写 `balance_key`，不回退到模型 API key。12ZX 复用 NewAPI 余额预设，`balance_key` 填 `api.12zx.net` 的系统访问令牌。
- `balance_key` 中的 `user_id` 可省略；原先写在 `headers.New-Api-User` 的 ID 请移入 `user_id`。
- 余额查询仅在关闭 `balanceUseWafer` 时沿用该供应商合并后的固定请求头；`New-Api-User` 由 `balance_key.user_id` 提供，不读取 `headers` 中的同名请求头。
- 余额查询只使用首个 `baseURL`，超时 60 秒。
- 池账号配置池级 `balance_key` 时只查询一次；否则按池内凭据去重查询并求和，最多 4 个并发。
- 池内部分成功时显示部分余额；全部失败时不显示余额。不同凭据可能指向同一钱包，请确保单位相同且额度可相加。

### 添加余额预设

在插件目录的 `balance_presets/<id>/` 放入 `preset.json` 和 `index.ts`，参考 [DeepSeek](../balance_presets/deepseek/)。服务启动时扫描声明，配置页按 `order` 升序展示，同序按 ID 排列。首次查询才加载入口，入口以服务用户权限运行，只安装可信来源的代码。增删或修改后重启独立服务，重新加载插件并刷新配置页，无需编译。

例如在 `balance_presets/wallet/` 下创建以下声明。

```json
{
  "id": "wallet",
  "name": "钱包余额",
  "order": 60,
  "fallbackToApiKey": true,
  "summary": "查询钱包余额。",
  "hint": "留空使用账号 API key。"
}
```

ID 与目录名相同，使用小写字母、数字和单个连字符分隔的片段。`none` 和 `custom` 为保留名。`fallbackToApiKey` 为 false 时只查询显式配置的 `balance_key`。可用 `baseURLs` 数组限制首个 API 地址。未配置余额方式或配置为 true 时使用排序首个标有 `default: true` 的预设（内置 OpenAI），没有默认预设时关闭查询。

在同目录的 `index.ts` 实现查询，再将供应商的 `balance` 设为 `{ "type": "preset", "preset": "wallet" }`。

```ts
import { amount, definePreset, httpFailure, responseBody, UpstreamBalanceError } from "../../src/lib/balance/sdk.ts";

export default definePreset({
  async run(ctx) {
    const response = await ctx.fetch("wallet");
    const { body, content } = await responseBody(response);
    if (!response.ok) throw httpFailure(response, body, content);
    const balance = amount(body?.balance, true);
    if (balance === undefined) throw new UpstreamBalanceError("余额字段无效", content);
    return balance;
  },
});
```

`ctx` 包含下方自定义余额查询的上下文字段，以及 `useWafer` 和请求选项 `options`。`ctx.fetch` 自动应用同源认证、超时、重定向限制和供应商网络设置。每次调用返回一个有限数值，账号池由服务汇总。

### 自定义余额查询

默认模板、引用模板和供应商中的 `balance` 按层整体覆盖。预设写作 `{"type":"preset","preset":"openai"}`，预设 ID 见上表。关闭查询使用 `false`。旧字符串和布尔值可直接读取。

自定义查询以服务权限执行。`type: "code"` 的 `source` 是异步函数体，`upload` 保存 JS 模块源码，`module` 指定相对于插件根目录的本地模块路径。模块默认导出接收 `ctx` 的函数。例如函数体可以写成

```js
const response = await ctx.fetch("wallet");
if (!response.ok) throw new Error("读取余额失败");
return (await response.json()).balance;
```

每个去重后的显式 `balance_key` 调用一次，返回有限数值。`ctx` 提供供应商 `id`、首个 `baseURL`、余额令牌 `key`、可选的 `userId`、`headers`、共享的 `signal` 和 `fetch(path, init?)`。相对路径按首个 API 地址解析，同源请求默认使用余额令牌的 Bearer 认证，显式传入 headers 会替换默认请求头。脚本与预设共用 60 秒超时、最多四路并发、按池汇总和部分失败处理。

## 多地址、密钥池与重试

- 先试完当前 key 的全部 URL，再切换下一个 key。
- 失败项移到队尾，成功不轮换；每个 URL 与 key 的组合最多尝试一次。
- 收到 2xx 后不再重试；全部失败返回最后的错误。
- 地址与密钥须属于可互换的同一服务；网络断开或 5xx 可能已在上游执行，注意重复执行与计费风险。
- fallback 顺序只保存在内存中，重载后按配置顺序重新开始。

`retry` 默认关闭，可继承自默认模板或引用模板：

```jsonc
"retry": {
  "sameKeyRetries": 2,
  "initialDelayMs": 500,
  "maxDelayMs": 30000,
  "pool": { "sameKeyRetries": 1, "switchKeyRetries": 2 }
}
```

- 作用于所有经过供应商路由的上游请求：推理、压缩/摘要、模型发现、图片/搜索与管理路由。
- 网络异常、单次尝试超时、HTTP `408`、`429`、`5xx` 触发指数退避；其他 `4xx` 不原地重试。
- 同一供应商内仍按 fallback 规则立即换 `baseURL` 或 key；收到 2xx 后不再重试，正文/SSE 中途错误也不重试。
- 各层按字段合并后，单账号取 `maxRetries`，账号池取 `pool.sameKeyRetries`。缺省时共用 `sameKeyRetries`（0–20，默认 0）。继承的独立值及显式 0 优先于通用值。示例中单账号额外重试 2 次，池内每把密钥额外重试 1 次。
- 账号池用 `pool.switchKeyRetries` 限制切换次数；省略 `switchKeyRetries` 时尝试全部 key，设为 `0` 时只使用当前 key。
- 第 `n` 次重试前等待 `min(maxDelayMs, initialDelayMs × 2^(n-1))`；有效 `Retry-After` 优先，并受 `maxDelayMs` 约束。
- 等待可被请求取消或静默超时中断，且不重置静默超时。
- 同 key 原地重试复用上游 session ID；换 key 生成新 session ID；只有最终 2xx 才更新会话 key 绑定。
- 重试与 fallback 都可能重复执行已到达上游的请求，注意重复执行与计费风险。

## 会话密钥粘性

默认开启。同一会话优先使用上次成功响应的密钥，不受其他请求影响。

- 通过请求头 `session-id` / `session_id` / `x-session-id`、请求体 `session_id` / `metadata.session_id`，或 thread / conversation / `prompt_cache_key` 识别会话，并按模型隔离。
- 绑定的密钥不可用时，先尝试它的全部 URL，再切换其他密钥；成功后更新绑定。
- 切换密钥时自动生成新的上游 sessionId，客户端会话标识不变。
- 绑定只保存密钥摘要，不保存密钥原文；地址或密钥池变更后旧绑定失效。
- 不固定 URL，也不阻止失败回退。

## 会话轮换

`maxRequests` 大于 0 或设为 `[最小, 最大]` 整数范围时，按上游模型调用次数轮换上游 session ID。

- 同一 `session-id` 下的不同 thread 与 `prompt_cache_key` 共用一份计数，并按模型隔离。
- 同供应商的推理（成功终态）、Responses 原生压缩、`/responses/compact` 与摘要调用计入次数；外部摘要与 `alpha/search` 不计入。
- `maxRequests` 为 `[最小, 最大]`（均为 1–100000 且最小不超过最大）时，每个上游会话周期独立随机抽取一个整数上限并持久化，直到轮换或切换密钥后才为新周期重新抽取；配置区间变更且已存上限超出新区间时重新抽取。
- 计数达到当前周期上限后，下一次上游模型调用前生成新的 session ID 并重新计数；客户端会话标识保持不变。
- 默认只轮换上游会话 ID。`dialogue` 用模型重建一轮简短对话，`newSession` 生成多行交接摘要，保留任务、用户纠正、进度、工具结果和待办。同供应商生成交接摘要时，正式推理使用独立的会话 ID。
- 重建 Responses 历史时，插件解除旧的 `previous_response_id` 引用，或用保留的历史创建新的上游 conversation。推理成功后才提交新的客户端映射。

## 接管路由

顶层 `takeoverRouting.enabled` 为 `true` 时，只向 Magpie 注册一个供应商和一个合成账号。`takeoverRouting.provider.id` 默认为 `advanced-provider`，须以小写字母或数字开头，后续可使用小写字母、数字、`_` 和 `-`。开启接管时，公开 ID 不能与 `providers` 中的键重复。关闭后恢复每个供应商独立注册。

```jsonc
{
  "version": 3,
  "takeoverRouting": {
    "enabled": true,
    "perProvider": false,
    "provider": { "id": "my-route", "name": "高级供应商" },
    "order": ["main", "backup"],
    "metadata": {
      "coder": { "protocol": "chat", "name": "统一编程模型", "tool_call": true },
      "assistant": { "targets": ["main/coder", "chat"], "name": "助手" }
    }
  }
}
```

- `perProvider` 默认为 `false`，合并所有启用供应商的同名模型。开启后按 `providers` 定义顺序公开 `供应商 ID/模型别名`，保留并忽略 `order`，页面隐藏路由优先级。每次请求只使用指定供应商的账号和 key。例如 `main/org/coder` 对应 `main` 的 `org/coder`，转发时使用该模型的 `id` 或原别名。
- 省略 `models` 的供应商只贡献成功发现的模型。某个供应商发现失败不影响其他供应商。`models.keys` 只限制账号能否接模型，不改变公开清单。
- `order` 只排序整个供应商；未列出的启用供应商按 `providers` 定义顺序追加，未知或重复条目忽略。
- `metadata` 的键是完整公开模型 ID。省略 `targets` 时仅覆盖同名公开模型的声明。指定 `targets` 时创建或替换该 ID 的路由，分供应商模式也保留自定义 ID。
- `targets` 为有序非空字符串数组。两种模式下都先按 `供应商 ID/上游别名` 精确匹配，未命中时按完整上游别名聚合同名模型。目标只引用原始上游，支持带 `/` 的模型名。聚合目标沿用当前供应商顺序，同一供应商的同一别名只展开一次。
- 按目标顺序跳过缺失项，首个可用目标的首个候选提供协议、名称、能力、模态和限额，当前公开 ID 的手动覆盖优先。所有目标都缺失时保留配置，暂不注册该 ID。
- 服务展开候选的顺序：`order` 中的供应商 → 供应商账号配置顺序 → 账号池中的 key 顺序。一把具体 key 是一次尝试；同一把 key 内继续尝试多个地址和重试。接管模式由路由层选择 key，账号池不再自行换 key。
- 会话优先固定到上次成功终态响应的具体 key（供应商、账号、key 摘要和目标模型身份）。即使调整顺序，下次仍先试这把 key；失败后按优先级尝试其他候选。全部失败不改绑；删除 key、账号、供应商或改变目标模型身份会使旧绑定失效。无会话标识的请求不绑定。
- 注册时保留主协议的 `npm`，在模型顶层 `also` 列出另外两个 AI SDK 包名，供应商启用 `passthrough`。静态注册、自动发现和账号模型刷新使用同一声明。
- 每次尝试都从规范会话重新生成目标请求并改写为目标模型 ID；实际入站协议与候选协议不同时，再转换请求、响应和流式事件。转换覆盖常见文本、图像输入、函数工具调用/结果、工具选择和生成参数。
- 原生压缩端点、`alpha/search`、生图与文件管理以及无法无损表示的内置/托管工具、加密内容等不会跨协议模拟：发出请求前可拒绝并尝试下一候选；已经返回 2xx 后按公开协议报错。上游自己的压缩、摘要和会话仍在目标协议里执行。
- 接管会话层保存公开协议侧的历史与响应引用，因此 `previous_response_id` 等后续请求可以换供应商甚至换协议继续同一会话；仅原上游可理解的加密内容和签名随终态保存，后续使用受来源、协议和目标限制。
- 任一候选返回网络错误、非 2xx 或请求无法转换时，尝试下一候选。
- 上游返回 2xx 后，接管路由先读取并缓冲上游 SSE，只有收到终态才提交会话并一次性返回公开流/响应；首次成功前不向客户端发送半截响应。流在终态前报错时，把已经收集的 assistant 文本、推理和工具调用追加到下一轮输入；同一 key 的原地重试次数沿用 `retry.sameKeyRetries` 及账号类型覆盖规则，`retry.pool.switchKeyRetries` 省略时尝试全部 key，设为 `0` 只使用当前 key，预算耗尽后按顺序切换下一个候选。
- 无法恢复时返回最后一次失败详情：优先上游 `error.message`，没有时返回 HTTP 状态码（`Upstream returned HTTP <status>`）或连接错误类型/码，消息在返回前脱敏。
- 接管模式的候选网络错误、非 2xx、mid-response 错误、每次重试和最终失败都会写入请求记录；成功完成的请求同样记录，`providerId` 为公开供应商 ID，`accountId` 为 `底层供应商/账号:keyHash`。请求头、响应体和错误消息按凭据脱敏，取消的请求不记录。
- 请求记录支持全部 / 成功 / 失败筛选，并与供应商、账号和关键字组合使用。成功按实际响应终态判断，HTTP 200 携带失败事件归为失败。详情按入站请求、出站请求、上游响应、网关响应分阶段展示。入站保留协议转换前的请求，出站记录实际尝试的上游地址、请求头与改写后的正文。流式响应按应用层数据记录，网关返回的内容在流结束时写回同一请求的所有记录。网络未建连、网关提前拒绝或历史记录缺失的阶段显示为未记录。
- 请求详情默认保留最近 1 小时，由顶层 `requestHistoryHours` 控制（整数 1–8760），按滚动时间窗口自动清理，跨午夜连续保留。初始化、读写记录和后台每分钟清理时删除过期详情；缩短时长后清理超出新窗口的记录。窗口内按时间倒序展示全部记录。请求头与响应头各截断到 32 KiB，请求体与响应体各截断到 64 KiB。概览的 30 天聚合统计独立保留。SQLite 页缓存限制为 4 MiB，其余数据库页通过操作系统 mmap 按需映射。
- 每个候选使用目标供应商自己的超时、重试和地址 fallback。失败尝试可能已在上游产生副作用，切换可能导致重复执行或计费。
- 公开模型、元数据覆盖、候选或注册形状变化会同步当前 Magpie；纯调度顺序调整在保存后即时生效。

## 供应商网关与透传策略

### 账号上游协议

在「供应商 → API key / 账号池」中为每个账号单独勾选上游协议。账号池在外层选择协议，池内所有密钥共用。字段 `protocols` 是非空数组，顺序不影响选择。

```json
{
  "key": [
    {
      "id": "main",
      "key": "replace-with-key",
      "protocols": ["responses", "anthropic", "chat"]
    },
    {
      "id": "backup",
      "keys": ["replace-with-key-a", "replace-with-key-b"],
      "protocols": ["chat", "anthropic"]
    }
  ]
}
```

插件先按原有顺序选账号，再在该账号支持的协议中优先匹配入站协议。没有匹配时，按 **Responses → Messages → Chat Completions** 选择第一个可用协议。接管路由切换账号时重新选择，所选协议决定请求路径、认证头和字段透传规则。

| 客户端接口 | 上例 main | 上例 backup |
| --- | --- | --- |
| `/responses` | Responses | Messages |
| `/messages` | Messages | Messages |
| `/chat/completions` | Chat Completions | Chat Completions |

单个账号也可直接使用 `"key": { "key": "replace-with-key", "protocols": ["anthropic"] }`。字符串简写及未指定协议的账号沿用旧版供应商或模板的 `protocol`，缺省为 `responses`。模型发现和签到等没有入站推理协议的操作使用该账号的首选协议。

账号也可用 `protocol` 字符串或数组，和 `protocols` 二选一。多选时，账号的首选协议按固定优先级确定。每个账号按协议隔离上游请求、认证和重试传输。WebSocket 和 Responses 原生压缩只对实际选择 Responses 的请求生效。仅启用原生压缩时，其他协议关闭该压缩模式。通用搜索适用于 Responses 和 Messages。接管路由的模型目录只汇总符合模型 `keys` 限制的账号协议。

### 供应商字段策略

独立供应商和接管候选共用 `providers.<id>.gateway`。在「供应商 → 连接」设置，或在默认模板和命名模板中设置。配置按默认模板、引用模板、供应商的顺序合并，`fields` 数组整体覆盖。服务启动或页面导入时，旧版 `takeoverRouting.headers` 和 `takeoverRouting.body` 会迁移到 `defaultTemplate.gateway`。若新旧位置同时配置同一项，迁移停止并保留原文件。供应商已有的 `headers` 仍配置固定请求头。

```json
{
  "gateway": {
    "headers": { "mode": "whitelist", "fields": ["X-Trace-Id"] },
    "body": { "mode": "blacklist", "fields": ["debug"] }
  }
}
```

独立供应商和接管路由都向 Magpie 声明每个模型支持 Responses、Chat Completions 和 Anthropic Messages。Magpie 按客户端使用的接口将请求交给插件。接管路由的 `metadata.<模型>.protocol` 指定注册主协议，三个入口都可调用同一个公开模型 ID。

独立供应商根据 POST 路径 `/responses`、`/chat/completions`、`/messages` 识别入站协议，根据当前账号的 `protocols` 选择出口。跨协议时响应转回入口格式，重试限定在当前账号或密钥池内。原生推理沿用供应商的会话、压缩和流式传输。模型列表、搜索、图片和文件接口沿用各自的处理逻辑。

- 推理请求采用 inbound → IR → outbound。入站解析一次，消息、工具、生成选项、协议专用参数和扩展字段分开保存。每次尝试按目标协议重新编码。Chat 与 Responses 之间转换推理强度、文本详细程度和 JSON Schema 格式，Messages 使用 `output_config.format` 和 `metadata.user_id`，转回 OpenAI 时缺少名称的 JSON Schema 使用 `output`。转入 Messages 时仅映射双方共有的 effort 档位，移除采样参数。同协议 Messages 从 `2026-10-21` 起移除 `temperature`、`top_p` 和 `top_k`。协议专用选项只在对应协议输出。响应和 SSE 事件经统一表示转回公开协议。
- `headers` 和 `body` 分别控制请求头和 JSON 顶层扩展字段，默认均为 `{ "mode": "whitelist", "fields": [] }`。同协议时 `whitelist` 仅保留名单内扩展字段，`blacklist` 仅保留名单外扩展字段。跨协议时这两种模式都过滤扩展字段。`permissive` 忽略名单，允许同协议和跨协议透传。请求头名称忽略大小写，正文键名精确匹配。目标协议保留字段优先，鉴权、Cookie、传输控制头和会话标识独立处理。消息内容块、工具和响应事件继续按各自协议解析。
- `gateway-ir.ts` 保存有序项、内容块、来源协议和原始结构，`gateway-fields.ts` 区分协议选项与扩展字段，`protocol-translate.ts` 负责请求、响应、用量和 SSE 编解码。同协议正文未改动时独立供应商复用原始 JSON，接管模式改写公开 ID 并展开会话引用。跨协议和接管推理先缓冲至终态，再提交公开历史。独立供应商的跨协议历史按供应商、账号、上游及凭据隔离。
- 同协议保留嵌套扩展、托管工具、音频、压缩项、签名及原始 usage。跨协议转换支持内联文件、图像和多段工具结果。Chat 与 Responses 可互转内联 WAV 和 MP3。缺少等价表示的工具、音频或不透明项会触发转换错误。公开响应只输出可见推理，签名和密文保留在来源绑定的历史中。跨协议用量将 Messages 的缓存读取与创建计入 OpenAI 输入总量，反向转换时从总量扣除已知缓存量。没有独立缓存写入或推理字段的目标协议只输出能表达的计数。

## 压缩与响应行为

- 压缩或摘要期间，流式请求会发送保活：上游有进度时立即发送，静默时每 15 秒一次。
- `sessionRotationNotice` 和 `compactionNotice` 分别控制轮换与压缩提示，可同时开启。提示仅在客户端响应中出现。客户端回传历史时，插件在计数、缓存、压缩和转发前移除助手消息开头的提示和空文本消息，保留正文、工具调用和空的工具结果。
- 非流式响应与单个 SSE 事件上限为 16 MiB；WebSocket 单帧上限为 8 MiB，单条消息上限为 16 MiB。
- 「消息超限后」按原生压缩（`compaction_trigger`、`/responses/compact`）、模型摘要、本地打包的顺序尝试已勾选的方式。数组顺序不影响执行顺序。其他协议跳过原生压缩。清空选择保存为 `off`，调用次数超限策略独立生效。
- 旧配置省略 `compactionMode` 时沿用 `responses.enabled`、`summary.enabled` 和 `enablePack`。省略 `compactionTimeoutMs` 时优先沿用 `summary.timeoutMs`，其次为 `responses.timeoutMs`。原生压缩取消历史前缀字符上限，`summary.maxInputChars` 仅限制摘要输入。
- `pack` 在本地合并相邻的可打包消息，保留加密项、指令及完整的工具调用批次。打包忽略 `messageLimitFormat`。轮换时仍可独立使用模型重建历史。
- 仅轮换触发重建时，完整命中压缩缓存或缺少可安全缩短的历史会跳过摘要。摘要失败时，插件保留完整有效历史，在新会话继续推理。
- 同时触发两种上限时，优先按 `sessionRotationFormat` 重建历史。选择仅轮换或重建失败时，按消息超限策略压缩，跳过已失败的摘要。显式选择 `model` 时，摘要失败即返回错误。
- 消息超限时，压缩目标比例和强制压缩阈值以 `maxMessages` 为分母。仅调用次数超限时，以当前有效历史条数为分母。插件优先按 `compactionTargetRatio` 保留近期完整对话。预计保留比例超过 `maxRetainedRatio` 时触发强制压缩，同时保护当前用户指令和未完成的工具调用。保留比例恰好等于阈值时沿用常规压缩结果。
- 模型压缩按格式调整内置提示词或给 `summary.prompt` 补充输出要求。插件仅通过系统消息发送摘要指令。`line` 生成单行上下文，窗口仅能容纳当前指令时将上下文合入该消息。`dialogue` 要求模型返回包含 `user` 和 `assistant` 两个非空字符串的 JSON 对象，插件将其还原为一轮对话。
- 工具返回结果后触发模型压缩时，插件优先保留最近一条用户指令及其后的完整工具调用和结果。如果必须把该指令纳入摘要，`dialogue` 仍使用用户原话作为用户消息，并在助手消息中引用模型概括的用户需求。`line` 在原始指令和媒体内容前插入单行历史摘要，再次压缩时替换该摘要。
- Responses 历史中的 `system` 和 `developer` 指令阻碍单次摘要时，插件按 `summary.maxInputChars` 和完整的工具调用批次划分历史，原位保留指令。优先选择能减少最多消息的段，先检查能否满足消息数上限，再按照历史顺序请求摘要。同供应商的每次调用都计入 `maxRequests`。匹配可复用前缀时，`reasoning.content` 缺省与值为 `null` 等效，加密内容仍须匹配。
- 原生压缩返回加密项，默认按目标比例保留近期对话。显式设置 `messageLimitFormat` 时，`line` 选择最长的安全历史前缀，`dialogue` 在窗口允许时至少保留最近一轮完整对话。强制压缩阈值优先。
- 消息超限且所有已启用的压缩方式都失败时，尚未开流的请求返回 HTTP 422 和 `compaction_failed`。已开流的 Responses 请求通过 `response.failed` 的 `response.error` 返回各阶段失败原因，Chat 和 Anthropic 通过各自的 SSE 错误帧报告。
- 正常推理响应不做完整性校验，上游错误和不完整响应继续透传。只有足以恢复会话的响应才写入会话状态。
- 原生压缩、摘要和打包在各账号的状态目录中按客户端会话键覆盖保存一条前缀，写入后 24 小时过期。单凭据匿名请求共用一个槽位，多凭据匿名请求跳过缓存。读取时校验模型、工具、策略、凭据绑定及原始前 N 条消息的归一化哈希，命中后接上当前请求的剩余消息。合并到用户消息中的历史背景单独保存。上游 SID 轮换后仍可复用该前缀。
- 有效历史超限时重新压缩。摘要超过单次输入字符上限或上游报告上下文超长时，插件按完整轮次或已结束的工具批次切分，每次纳入上次结果，全部成功后写入最终前缀。每次同供应商调用计入会话预算。缺少安全切点或中间结果无法缩短时，按已配置的策略回退。
- `postCompactionEvents` 中的 `compaction` 包括原生压缩、摘要和打包成功。只复用缓存时跳过该事件。`sessionRotation` 对应 `maxRequests` 触发的轮换，包括内部压缩用完剩余次数后、推理前发生的轮换。可单独开启轮换并设置 `["sessionRotation"]`。
- Responses、Chat 和 Anthropic 收到新用户指令并触发压缩时，保留当前指令并跳过自动追加。强制压缩、同时轮换 session ID、重放同一条已压缩的指令也遵守此规则。Anthropic 的 `tool_result` 同时带有用户指令时，按新指令处理。
- 工具结果全部返回后触发压缩，或单独轮换 session ID 时，按配置在最终推理输入末尾追加一次 `user` 消息。自定义内容保留换行、空格和字面量 `{n}`。仍有工具结果待返回时跳过追加。
- `maxMessages` 包含上游会话或 `previous_response_id` 引用的历史。窗口已满时，插件将追加内容合并到末条用户消息，无法合并时跳过追加。前缀缓存保存追加前的历史。重读 Responses 会话时，插件用上游消息 ID 和内容摘要识别自动追加的文本，保留用户亲自输入的同文消息。
- `contextWindowPrompt` 会追加到正常推理的系统提示中，保留原有内容；不占 `maxMessages` 预算，不写入历史或缓存，也不用于压缩、摘要或搜索请求。

## 签到实现

Telegram 登录使用 Teleproto StringSession。服务通过配置写入队列更新 `telegramAccounts.sessions`，按账号 ID 保存 `{ session, userId }`。普通编辑接口省略会话，保存时保留应用凭据和账号 ID 均未变化的记录。导出接口包含会话，导入时显式提供的会话表优先。

签到配置、自定义代码、Telegram 账号与 HTTP 请求处理见[自定义签到](checkin.md)。

### 签到预设安装

旧版自行安装的签到预设请从 `presets/` 迁入 `checkin_presets/`，配置中的 ID 保持不变。插件启动时从 `balance_presets/<id>/` 和 `checkin_presets/<id>/` 分别读取余额与签到预设。

在插件安装目录的 `checkin_presets/<id>/` 放入 `preset.json` 和入口 `index.ts`，参考 [OmniAI](../checkin_presets/omniai/)。增删或修改后重启独立服务并刷新配置页，无需重新编译。只安装可信来源的预设：入口以服务用户权限运行。

- 服务启动时读取声明，配置页使用同一份清单。
- 目录名与 `id` 必须一致，使用小写字母、数字和单个连字符分段。
- 声明无效或缺少入口的预设会被跳过并记录警告；未安装的 ID 会报配置错误。
- 按 `order`、`id` 升序排列，优先选第一个 `default: true` 的预设，否则选列表首项。
- `name`、`description`、`ui.hint`、`credential` 控制页面说明与输入方式。
- `credential.mode` 为 `token` 或 `login`；`credential.scope: "account"` 把密钥池输入框放在池外层。
- `login` 可设 `credential.validateLogin: true` 在保存时检查用户名和口令。
- `telegram: true` 启用独立的 Telegram 账号选择；`baseURLs` 可限定首个 API 根地址。
- 入口默认导出带 `run(ctx)` 的对象，仅在签到时加载；可使用 [签到 SDK](../src/lib/checkin/sdk.ts) 的 `definePreset` 或 `definePanelPreset`。
- Sub2API 面板登录使用 SDK 的 `openSub2ApiSession` / `connectSub2ApiSession`。首次签到获取令牌，401 时刷新并重试一次。服务保存签到会话，并把轮换后的 refresh token 回写到对应账号的 `cred`。
- 升级后首次执行对应预设时，SDK 读取与当前凭据匹配的旧 `panel-auth` 会话。存在轮换值时，先以新凭据保存同一令牌对，再回写配置。NewAPI 仅更新 JSON 凭据中的 `new_api_refresh`。
- 预设和自定义签到可调用 `ctx.saveCredential(credential)` 保存完整的账号凭据。回写与页面保存共用写入队列，只更新配置修订号，继续使用现有运行时和注册修订号。
- 预设和自定义签到可调用 `ctx.queryBalance(): Promise<number>`，实时复用当前签到账号的 `balance` 配置、`balance_key`、池内凭据去重和网络设置。调用受签到信号和余额查询的 60 秒总时限共同限制；关闭查询、缺少凭据或出现部分失败时抛出脱敏错误。12ZX 的目标余额兑换通过该接口查询余额。
- 预设可通过 `ctx.balanceCredentials` 读取当前账号去重后的 `{ key, userId? }[]`，令牌自动加入结果脱敏列表。12ZX 使用余额凭据查询 `/api/user/self/public-quota/summary`，通过 Turnstile `quota_renew` 验证后向 `/api/user/self/public-quota/renew` 提交续期，再回读到期时间。独立 token 使用 `wafer-ts` 的 `createPatchrightTurnstileSolver().solve()` 获取，续期请求沿用返回的 User-Agent；首次使用前执行 `pnpm exec patchright install chromium`。建议每 12 小时运行签到，超时设置为 120000 毫秒，详见[12ZX 余额维持与自动续期](checkin.md#12zx-余额维持与自动续期)。
- NewAPI 账号口令登录（`api/status` 探测、Turnstile 拦截、`api/user/login?turnstile=`）使用 SDK 的 `newApiLogin`，凭据经 `parseNewApiAccount` 解析。
- TypeScript 入口使用可擦除的类型语法；`npm run typecheck` 同时检查主体和预设，不生成文件。

### 签到 SDK 与旧字段

- 旧版 `checkin.credential` / `checkin.credentials` 自动迁移到账号的 `cred`；配置页检测到旧字段时显示“迁移签到并保存”。
- 旧 `type: "module"` 本地路径配置仍兼容，但配置页不再提供路径编辑。
- 废弃的高级自动签到开关在导入旧配置时自动移除。

## 相关

- [README](../README.md)
- [自定义签到](checkin.md)
