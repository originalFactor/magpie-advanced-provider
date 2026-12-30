# 自定义签到

供应商签到由独立服务执行。配置 `checkin` 并为账号填写非空 `cred` 后按 Cron 自动执行。

```mermaid
flowchart LR
    C["checkin 配置"] --> S["独立服务"]
    S --> P["预设"]
    S --> U["上传模块"]
    S --> F["函数体"]
    P --> R["签到结果"]
    U --> R
    F --> R
```

| 方式 | `type` | 说明 |
| --- | --- | --- |
| 预设 | `preset` | 内置站点，见[预设](#预设) |
| 上传模块 | `upload` | 上传 `.js` / `.mjs`，默认导出异步函数 |
| 函数体 | `code` | 直接填写函数体 |

`checkin: false` 关闭签到。密钥池使用池级 `cred`，每池执行一次。示例见 [`examples/checkin.mjs`](../examples/checkin.mjs)。

## 执行与调度

- 服务仅在运行期间检查当前分钟，错过不补，失败不重试。
- 手动启动的独立服务在关闭 Magpie 后继续执行；自动服务随最后一个宿主退出关闭。
- 配置页的“立即签到”使用已保存配置，显示结果、奖励与错误。
- 有未保存草稿、正在保存或执行中时禁止手动签到。
- 多个重叠调用会合并为一次执行。

`checkinCron` 为五段 Cron，默认 `5 0 * * *`：

| 字段 | 范围 |
| --- | --- |
| 分 | 0–59 |
| 时 | 0–23 |
| 日 | 1–31 |
| 月 | 1–12 |
| 周 | 0–7，周日为 0 或 7 |

支持数字、`*`、列表、范围、步长，例如 `*/15`、`1-5/2`。日与周都不以 `*` 开头时任一匹配即可。`5 0,12 * * *` 表示每天 00:05 与 12:05 各执行一次。

## 预设

| 预设 | `preset` | `cred` 填写 |
| --- | --- | --- |
| Xingchi（星驰） | `xingchi` | 网页 refresh token |
| Keyruo | `keyruo` | 网页 refresh token；同级 `telegramAccount` 选已登录账号 |
| iOSAI | `iosai` | 网页 refresh token；同级 `telegramAccount` 选已登录账号 |
| AgentRouter | `agentrouter-account` | JSON `{"username":"…","secret":"…"}` |
| AnyRouter | `anyrouter` | JSON `{"username":"…","secret":"…"}` |
| NewAPI通用 | `newapi` | `access_token`；自动续期可用 JSON 添加 `new_api_refresh` |
| apikey.casa | `apikey-casa` | 网页 refresh token |
| OmniAI | `omniai` | 网页 refresh token |
| ChatflowsAI | `chatflowsai` | 网页 refresh token |
| OpenMinds | `openminds` | 官网 refresh token（`https://openminds.one`） |
| Zenshi | `zenshi` | `zenshi_session` 网页 Cookie |
| 12ZX | `12zx` | 12zx.net 官网 Cookie |
| Jarvis | `jarvis` | jarvisai.to 网页 refresh token |

```json
"checkin": {
  "type": "preset",
  "preset": "xingchi",
  "timeoutMs": 15000
}
```

- 签到默认经过 wafer-ts，忽略配置中的 `headers` 和 `checkin.headers`。
- 网页 refresh token 预设首次签到时换取 access token，令牌对保存在供应商私有状态目录的 `checkin/` 子目录中。服务把轮换后的 refresh token 写回账号的 `cred`，导出的配置包含新值。
- 升级后首次手动或定时执行对应签到时，服务会把匹配的旧签到会话中的 refresh token 回写到该账号的 `cred`。仍有效的 access token 会继续使用。回写期间 gateway 和插件继续运行。
- NewAPI通用要求首个 Base URL 使用 HTTPS，`cred` 直接填写 `access_token`（可带 `Bearer ` 前缀），使用 `/api/user/checkin` 查询状态和签到。自动续期时填写 JSON 字符串 `{"access_token":"…","new_api_refresh":"…"}`，`new_api_refresh` 为可选 Cookie 值，仅在收到 401 后调用 `/api/user/auth/refresh`。轮换时服务更新 `cred` 中的 `new_api_refresh`，新的 access token 继续保存在私有签到会话中。
- refresh token 失效后，重新登录站点并更新对应账号的 `cred`。
- Zenshi 每次最多开启 20 次免费宝箱，不购买额外机会。
- Jarvis 登录接口受 Turnstile 保护，只使用网页 refresh token 换取 access token 并保存轮换令牌。
- AgentRouter 与 AnyRouter 使用账号口令登录；AnyRouter 固定 `anyrouter.top`。AgentRouter 的阿里云 WAF 挑战由 `wafer-ts` 的本地 `happy-dom` 求解器自动处理，无需浏览器。口令明文保存在配置中，请勿提交到版本库。
- OpenMinds、12ZX 与 Jarvis 对首个 Base URL 有域名要求，例如 Jarvis 须为 `https://jarvisai.to`，12ZX 须为 `https://www.12zx.net` 或 `https://api.12zx.net`。

### 12ZX 余额维持与自动续期

选择 12ZX 预设后，在“维持余额（$）”填写目标金额，也可直接配置：

```json
{
  "baseURL": "https://api.12zx.net/v1",
  "key": {
    "key": "sk-model-key",
    "cred": "__Secure-next-auth.session-token=…",
    "balance_key": "公益站系统访问令牌"
  },
  "balance": { "type": "preset", "preset": "newapi" },
  "checkin": { "type": "preset", "preset": "12zx", "targetBalance": 20, "timeoutMs": 120000 },
  "checkinCron": "5 0,12 * * *"
}
```

每日按 `checkinCron` 签到后，通过 `ctx.queryBalance()` 调用当前账号的余额查询配置。12ZX 使用现有 NewAPI 余额预设，查询 `/api/user/self`，以 `quota / 500000` 得到美元余额。`balance_key` 填公益站系统访问令牌，用户 ID 可用 JSON 字符串配置，例如 `"{\"key\":\"系统访问令牌\",\"user_id\":42}"`。`cred` 填同一关联账号的主站 Cookie。

余额达到或超过目标时跳过兑换，低于目标时按兑换页汇率计算差额所需的整数算力，向上取整且最多兑换当次可用算力；算力不足时留待后续每日任务继续补足。余额查询关闭、缺少凭据或任一查询失败时跳过兑换。也可使用返回同一公益站账号美元余额的其他余额预设或自定义脚本。

`targetBalance` 接受非负有限数值，`0` 表示仅补足负余额；省略时兑换全部可用算力。已有结果待确认的兑换继续使用原请求确认。

配置公益站 `balance_key` 后，每次执行还会自动续期，余额达到目标并跳过兑换时照常续期。续期依次调用 `GET https://api.12zx.net/api/user/self/public-quota/summary`、读取 `/api/status` 的 `turnstile_site_key`，以 `quota_renew` action 获取新 token，再向 `POST /api/user/self/public-quota/renew` 发送 `{}` 和 `X-Turnstile-Token`。提交成功后重新读取到期摘要，记录最近到期时间。密钥池沿用当前账号去重后的余额凭据，逐个处理。

续期把当前尚未过期的公益余额延长到 24 小时，已过期余额无法恢复。没有可续期余额时跳过，`quota_renew_locked` 为 `true` 时报告锁定；验证失败和接口失败会显示在签到结果中。未配置余额凭据的账号继续执行签到和兑换。建议设置 `checkinCron: "5 0,12 * * *"` 每 12 小时执行一次，并将 `checkin.timeoutMs` 设为 `120000`，为续期和验证预留时间。

Turnstile token 使用 `wafer-ts` 0.3.0 的 `createPatchrightTurnstileSolver()` 获取，传入公益站 URL、`siteKey`、`action: "quota_renew"` 和签到取消信号。求解器负责无头 Chromium 的启动、验证和关闭，续期请求沿用返回的 User-Agent。依赖已包含 `patchright`，运行服务的用户首次使用前安装浏览器：

```sh
pnpm exec patchright install chromium
```

预设 SDK 的 `ctx.balanceCredentials` 提供当前账号去重后的 `{ key, userId? }[]`，沿用账号或池的 `balance_key` 解析规则，读取时将令牌加入结果脱敏列表。该字段仅提供给预设。续期请求使用这些系统访问令牌，主站 Cookie 只用于主站签到和兑换；浏览器只加载 Turnstile widget。

### Keyruo 兑换

```json
{
  "baseURL": "https://keyruo.com/v1",
  "key": { "key": "api-key", "telegramAccount": "personal", "cred": "refresh-token" },
  "checkin": { "type": "preset", "preset": "keyruo", "timeoutMs": 30000 }
}
```

预设核对 `@keyruobot` 的机器人 ID `9043183295`，发送 `/checkin`，只从新回复提取单个兑换码。

### iOSAI 兑换

```json
{
  "baseURL": "https://api.duduplus.cv/v1",
  "key": { "key": "api-key", "telegramAccount": "personal", "cred": "refresh-token" },
  "checkin": { "type": "preset", "preset": "iosai", "timeoutMs": 30000 }
}
```

预设核对 `@iosiosai_bot` 的机器人 ID `9206466789`，发送 `/checkin`，只从新回复提取单个兑换码。

兑换结果不明时不重发，请从机器人对话取码并手动兑换。

## Telegram 账号

Keyruo、iOSAI 和自定义签到可使用个人 Telegram 账号。所有账号共用一套应用凭据，不支持机器人登录。在配置顶层设置 `telegramAccounts`：

```json
{
  "version": 3,
  "telegramAccounts": {
    "apiId": 12345,
    "apiHash": "0123456789abcdef0123456789abcdef",
    "accounts": ["personal", "work"]
  }
}
```

1. 在 [my.telegram.org](https://my.telegram.org) 创建应用，将 API ID 与 API Hash 填入侧栏「Telegram Accounts」。
2. 添加不重复的账号 ID：小写字母、数字、`_`、`-`，以字母或数字开头。ID 是引用名，不是手机号。
3. 在供应商的单个账号或密钥池外层选择账号。Keyruo / iOSAI 用 `telegramAccount` 引用账号。
4. 点击「扫码登录」，用手机 Telegram 扫码，按需输入两步验证密码。

- 每轮扫码 180 秒，失败后重新扫码。
- 登录成功后，服务将 Teleproto StringSession 和 Telegram 用户 ID 明文写入 `options.json` 的 `telegramAccounts.sessions.<账号 ID>`，字段为 `session` 和 `userId`。二维码和两步验证密码不会写入配置。
- 服务启动或保存配置时，按 API ID、API Hash 和账号 ID 自动迁移 `$XDG_STATE_HOME/magpie-autocompact/_telegram/` 下的旧记录。配置中的会话优先，写入成功后清理对应旧文件。
- 导出文件包含登录凭据，请设置加密密码。迁移时在新机器导入并保存即可复用有效会话。改名、删除账号或更换应用会移除对应会话。撤销远程授权请使用 Telegram 设备管理。
- 扫码与签到使用服务启动环境中的 `HTTPS_PROXY` / `HTTP_PROXY`，支持 HTTP、HTTPS 和 SOCKS5。修改代理后重启服务及插件。
- 远程明文 HTTP 会暴露配置、二维码与两步验证密码，请仅在可信网络使用并优先启用 HTTPS。

## 自定义代码

上传模块：

```json
"checkin": {
  "type": "upload",
  "source": "export default async function(ctx) { return { outcome: 'inactive' }; }",
  "timeoutMs": 15000
}
```

直接填写函数体：

```json
"checkin": {
  "type": "code",
  "source": "return { outcome: 'inactive', message: '请按站点接口实现签到' };",
  "timeoutMs": 15000
}
```

**代码在独立服务的 Bun 进程内以当前用户权限运行，不是沙箱。** 仅使用自己编写或审查过的代码。

- 模块需默认导出异步函数；不支持相对路径导入，可使用 `node:` 内置模块。
- `timeoutMs` 默认 `30000`，最小 `100`，不支持 `0`。
- 超时取消异步等待、`ctx.fetch` 和 Telegram 操作，无法中断同步死循环。
- `ctx.fetch` 不跟随重定向，普通网络错误不自动重试；检测到 ACW、阿里云 WAF、Baxia 或 Cloudflare 挑战时自动求解并重放原请求（默认最多 3 轮）。使用全局 `fetch` 时请传入 `ctx.signal`。
- `ctx.fetch` 保留脚本或预设显式传入的请求头。需要使用首个 API key 认证时传入 `headers: ctx.headers`。

`ctx` 字段：

| 字段 | 内容 |
| --- | --- |
| `id` / `protocol` | 供应商 ID 和协议类型 |
| `baseURL` / `baseURLs` | 首个 API 地址和全部地址 |
| `key` / `keys` | 首个推理密钥和密钥池 |
| `credential` | 当前账号绑定的 `cred`，省略为 `""` |
| `saveCredential(credential)` | 服务内可用的异步回写接口，持久化当前签到账号的完整 `cred` 字符串 |
| `telegram` | 仅匹配全局账号时提供 |
| `headers` | 首个密钥的认证信息和协议所需的请求头 |
| `signal` | 超时或结束时取消的 `AbortSignal` |
| `fetch` | 发起请求，默认不附带 API key |
| `queryBalance()` | 按当前账号或密钥池的 `balance` 配置实时查询，返回完整余额数值；沿用 `balance_key`、去重汇总、`balanceUseWafer` 与网络设置，受签到超时限制 |
| `provider` | 供应商描述副本 |
| `refreshToken` | 可选的 `checkin.refreshToken` |

`ctx.fetch` 的相对地址基于首个 API 根路径，`/` 开头基于站点根目录。

预设与自定义签到都可调用 `await ctx.queryBalance()`。每次调用发起新的余额查询；查询关闭、缺少余额凭据、全部失败或池内部分失败时抛出错误，返回的错误会脱敏。可在签到前后分别查询；密钥池按池级 `balance_key` 或去重后的池内余额凭据查询并汇总，范围为当前签到账号。

`await ctx.saveCredential(newRefreshToken)` 可以替换直接存放 refresh token 的 `cred`。对于 JSON 凭据，请传入更新后的完整 JSON 字符串。回写会更新配置修订号，继续使用当前服务运行时和宿主注册。继承的账号列表首次回写时会在当前供应商下生成账号配置覆盖。

`ctx.telegram` 只提供以下操作，消息格式为 `{ id, text, out, buttons }`；不会把客户端、授权或回调数据交给脚本。

- `sendMessage(peer, text)` 发送纯文本并返回消息。
- `getMessages(peer, limit = 10)` 从新到旧读取 1–100 条消息。
- `waitForReply(peer, afterId)` 从消息 ID 之后查找第一条非本人消息，等待回复时每秒轮询。
- `clickButton(peer, messageId, text)` 点击唯一精确匹配的回调按钮。

```js
if (!ctx.telegram) return { outcome: "failed", message: "未绑定 Telegram 账号" };
const sent = await ctx.telegram.sendMessage("@example_checkin_bot", "/checkin");
const reply = await ctx.telegram.waitForReply("@example_checkin_bot", sent.id);
return reply.text === "今日签到成功" ? { outcome: "claimed" } : { outcome: "failed" };
```

返回 `{ outcome, credit?, streak?, message?, until? }`：

| 字段 | 说明 |
| --- | --- |
| `outcome` | 必填：`claimed`、`done`、`ineligible`、`inactive`、`captcha`、`failed` |
| `credit` / `streak` | 非负数值：奖励额度与连续天数 |
| `until` | 下次签到时间，RFC 3339 或 epoch 毫秒 |
| `message` | 给用户的提示，不要包含上游正文或凭据 |

### 签到与余额请求

签到脚本和预设的 `ctx.fetch` 默认使用 [wafer-ts](https://github.com/originalFactor/wafer-ts)。HTTP 传输沿用宿主 `fetch`，保留 `http1Only`、`rejectUnauthorized`、禁止重定向与请求超时设置；余额查询仅在 `balanceUseWafer: true` 时使用 wafer-ts。推理和模型列表请求始终跳过 wafer-ts。启用 wafer-ts 的请求会自动识别并处理 ACW、阿里云 WAF、Baxia 与 Cloudflare 挑战。

- 每次签到使用独立 Cookie 会话，同次执行的请求可以复用站点 Cookie；账号之间和不同执行之间相互隔离。
- 余额请求使用单次请求 Cookie 会话，密钥池共享 60 秒总时限，最多同时查询 4 个 key。
- 普通失败不自动重试；检测到 WAF 挑战后自动求解并重放原请求。
- 阿里云 WAF 滑块验证码由纯 JavaScript 求解器在本地 `happy-dom` 仿真环境中处理，无需浏览器；完成后缓存同源 WAF Cookie。求解请求使用内置的 Windows 桌面 Chrome UA 随机列表，读取服务启动环境中的 `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`，并按 `NO_PROXY` 跳过直连地址。
- Cloudflare 浏览器求解使用随插件安装的 `patchright`，首次使用前执行 `pnpm exec patchright install chromium` 安装浏览器。签到总超时应覆盖浏览器启动和请求耗时。
- 自定义签到代码通过 `ctx.fetch` 发起请求；独立 Turnstile token 使用 `wafer-ts` 的 `createPatchrightTurnstileSolver().solve()` 获取，再按站点要求随请求提交。

## 相关

- [README](../README.md)
- [开发文档](development.md)
