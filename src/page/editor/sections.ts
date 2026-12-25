// 表单分区定义：全局/模板/供应商三层的字段布局（顺序按依赖排列：余额与签到先于账号）。
import { CONTEXT_WINDOW_PROMPT, DEFAULT_POST_COMPACTION_INPUT } from "../../lib/compaction-prompts.ts";

const L = globalThis.AutocompactLogic;

export interface SectionField {
  type: string;
  path: string[];
  label: string;
  wide?: boolean;
  hint?: string;
  placeholder?: string;
  customPrefill?: string;
  def?: string | number | boolean;
  min?: number;
  max?: number;
  rows?: number;
  disabled?: boolean;
  rerender?: boolean;
  noReset?: boolean;
  own?: boolean;
  options?: string[];
  addLabel?: string;
}

export interface Section {
  title: string;
  desc?: string;
  note?: string;
  fields: SectionField[];
}

/** 生成当前选中图层的表单分区。 */
export function buildSections(provider: boolean, protocol: PageProtocol | undefined): Section[] {
  const notResponses = protocol !== undefined && protocol !== "responses";
  const bool = (path: string[], label: string, hint: string, extra: Partial<SectionField> = {}): SectionField =>
    ({ type: "bool", path, label, hint, ...extra });
  return [
    { title: "基本", desc: provider ? "名称、协议与模板引用。" : "协议。", fields: [
      ...(provider ? [
        bool(["enabled"], "启用", "关闭后不再注册，数据保留。", { def: true }),
        { type: "text", path: ["name"], label: "显示名称", hint: "默认使用供应商 ID。" },
      ] : []),
      { type: "select", path: ["protocol"], label: "上游协议", options: ["responses", "chat", "anthropic"], def: "responses", rerender: true, hint: "决定请求路径：/responses、/chat/completions 或 /messages。" },
      ...(provider ? [{ type: "templates", path: ["templates"], label: "引用模板", wide: true, hint: "按顺序覆盖全局设置，供应商自身优先。" }] : []),
    ] },
    { title: "连接", desc: provider ? "上游地址、请求头与传输选项。" : "请求头、超时与传输选项。", fields: [
      ...(provider ? [{ type: "urls", path: ["baseURL"], label: "Base URL", wide: true, addLabel: "添加备用地址", placeholder: "https://example.com/v1", hint: "API 根地址（如 /v1），多个地址按顺序故障转移。" }] : []),
      { type: "headers", path: ["headers"], label: "固定请求头", wide: true, hint: "不要放 Authorization，认证使用密钥。" },
      bool(["http1Only"], "强制 HTTP/1.1", "仅对本供应商生效。", { def: false }),
      bool(["rejectUnauthorized"], "校验 HTTPS 证书", "关闭会跳过证书校验，仅用于自签名的开发环境。", { def: true }),
      { type: "int", path: ["timeoutMs"], label: "静默超时（ms）", min: 0, def: 120000, hint: "两个事件之间的最长等待，0 为不限。" },
    ] },
    { title: "重试", desc: "上游瞬时失败时按指数退避重试；网络异常、408、429 和 5xx 触发，2xx 后不重试。", fields: [
      { type: "int", path: ["retry", "maxRetries"], label: "单账号重试次数", min: 0, max: 20, def: 0, hint: "单个账号（非账号池）额外重试次数；0 关闭。" },
      { type: "int", path: ["retry", "pool", "sameKeyRetries"], label: "池内原地重试次数", min: 0, max: 20, def: 0, hint: "账号池每个 key 先按此次数原地退避重试，再换 key。" },
      { type: "int", path: ["retry", "pool", "switchKeyRetries"], label: "池内换 key 次数", min: 0, max: 20, hint: "换到不同 key 的次数上限；留空沿用现有尝试全部 key。" },
      { type: "int", path: ["retry", "initialDelayMs"], label: "首次退避（ms）", min: 0, max: 600000, def: 500, hint: "第 n 次重试等待 min(最大退避, 首次退避 × 2^(n-1))。" },
      { type: "int", path: ["retry", "maxDelayMs"], label: "最大退避（ms）", min: 0, max: 600000, def: 30000, hint: "单次等待上限；Retry-After 也受此限制。" },
    ] },
    { title: "余额查询", desc: "选择余额接口样式，账号卡片里的 balance_key 随之切换。", fields: [
      { type: "balance", path: ["balance"], label: "余额显示", def: "openai", hint: "选择余额查询接口样式；默认使用 OpenAI style。仅用于显示，不影响路由或推理。" },
    ] },
    { title: "供应商签到", desc: "选择签到方式，账号卡片里的 cred 随所选预设切换。", fields: [
      { type: "checkin", path: ["checkin"], label: "签到方式", wide: true, hint: "签到策略可全局或按模板继承；签到凭据需通过每个 API key 对象的 cred 单独绑定，有凭据的账号参与签到。" },
      { type: "cron", path: ["checkinCron"], label: "签到 Cron", def: L.checkinCron.defaultExpression, wide: true, hint: "独立服务后台调度；配置签到方式及账号或池外层 cred 即启用。点击各项选择时间，或填写五段表达式。按服务本地时间执行，错过不补，失败不重试。" },
    ] },
    ...(provider ? [
      { title: "账号与密钥", desc: "同一供应商下的每个 API key / 池注册为独立 Magpie auth 账号。", fields: [
        { type: "keyConfig", path: ["key"], label: "API key / 账号池", wide: true, hint: "可填写账号 ID、显示名称、cred（签到凭据）和 balance_key（余额令牌）；账号池可添加多把密钥并分别绑定凭据。cred 与 balance_key 的填写方式随上方签到预设和余额方式自动切换。" },
      ] },
      { title: "模型", desc: "自动获取、ID 列表或手动声明。", fields: [{ type: "models", path: ["models"], label: "模型列表", wide: true }] },
    ] : []),
    { title: "压缩策略", desc: "触发条件、保留比例与提示词。", fields: [
      { type: "int", path: ["maxMessages"], label: "消息数上限", min: 0, max: 100000, def: 0, hint: "消息数超过该值才压缩；0 或留空表示不压缩。" },
      { type: "ratio", path: ["compactionTargetRatio"], label: "压缩目标比例", min: 0, max: 1, def: 0.5, hint: "压缩后保留 maxMessages 的此比例（0–1）。" },
      { type: "ratio", path: ["maxRetainedRatio"], label: "强制压缩阈值", min: 0, max: 1, hint: "保留比例超过此值时强制压缩历史，保留当前用户指令。留空则禁用。" },
      bool(["enablePack"], "启用 pack", "最后一级压缩；关闭后全部失败会返回 422。", { def: true }),
      bool(["compactionNotice"], "压缩后输出提示", "压缩成功后仅在客户端显示提示。", { def: false }),
      { type: "int", path: ["maxRequests"], label: "session ID 轮换（调用数）", min: 0, max: 100000, def: 0, hint: "同一 Session-Id 累计调用达到该值后，在下一次上游调用前更换 session ID；含同供应商压缩与摘要。" },
      { type: "prompt", path: ["postCompactionInput"], label: "追加用户输入", wide: true, customPrefill: DEFAULT_POST_COMPACTION_INPUT,
        hint: `内置内容为“${DEFAULT_POST_COMPACTION_INPUT}”。自定义内容按原文发送，保留 {n}。` },
      { type: "events", path: ["postCompactionEvents"], label: "追加时机", wide: true,
        hint: "每次请求最多追加一次。用户新指令触发压缩或仍有工具结果待返回时跳过追加。" },
      { type: "prompt", path: ["contextWindowPrompt"], label: "节约上下文提示词", wide: true, customPrefill: CONTEXT_WINDOW_PROMPT,
        hint: "仅在消息数上限大于 0 时生效。自定义提示词中的 {n} 会替换为该上限。" },
    ] },
    { title: "摘要", desc: "摘要阶段的服务、模型与限额。", fields: [
      bool(["summary", "enabled"], "启用摘要", "关闭后跳过摘要阶段。", { def: true }),
      { type: "providerRef", path: ["summary", "provider"], label: "摘要服务", hint: "默认使用当前供应商，也可选其他已启用的供应商。" },
      { type: "text", path: ["summary", "model"], label: "摘要模型", hint: "别名或实际 ID；所选供应商未配置 models 时必填。" },
      { type: "int", path: ["summary", "timeoutMs"], label: "摘要超时（ms）", min: 0, def: 25000 },
      { type: "int", path: ["summary", "maxTokens"], label: "摘要输出 token 上限", min: 0, def: 2048, hint: "0 表示不限制，由上游决定。" },
      { type: "int", path: ["summary", "maxInputChars"], label: "摘要输入字符上限", min: 0, def: 200000, hint: "0 为不限。" },
      { type: "textarea", path: ["summary", "prompt"], label: "摘要提示词", wide: true, rows: 4, hint: "替换默认摘要提示词；留空使用默认值。" },
    ] },
    { title: "Responses 原生压缩", desc: "仅 responses 协议使用。", note: protocol !== undefined && protocol !== "responses" ? "仅 responses 协议生效。" : "", fields: [
      bool(["responses", "enabled"], "启用原生压缩", "关闭后跳过原生压缩，直接进入摘要。", { def: true }),
      { type: "int", path: ["responses", "timeoutMs"], label: "单次尝试超时（ms）", min: 0, def: 25000, hint: "0 为不限。" },
      { type: "int", path: ["responses", "maxInputChars"], label: "历史前缀字符上限", min: 0, def: 2000000, hint: "0 为不限。" },
    ] },
    { title: "搜索与传输", desc: "联网搜索能力与 Responses WebSocket 传输。", fields: [
      bool(["enableSearch"], "通用搜索", "向 Magpie 注册搜索能力，支持 responses 和 anthropic。", { def: false, disabled: protocol === "chat" }),
      bool(["enableAlphaSearch"], "Alpha 搜索", "仅 responses；宿主可能不转发，详见 README。", { def: false, disabled: notResponses }),
      bool(["enableWebSocket"], "WebSocket 传输", "仅 responses；上游推理改用 Responses WebSocket（文本帧 response.create），失败按回退策略重试。", { def: false, disabled: notResponses }),
    ] },
    { title: "诊断与存储", desc: "诊断日志与对话状态目录。", fields: [
      bool(["diagnostics"], "诊断日志", "将请求结构和压缩结果写入独立服务日志，不记录正文或凭据。显式启动时查看服务终端输出；自动启动不写入 Magpie 日志，排查时请手动运行 npm run service。", { def: false }),
      { type: "text", path: ["stateDir"], label: "状态目录", wide: true, hint: "存放对话状态，每个供应商需使用独立目录；同一供应商的后续账号自动使用子目录。留空使用默认位置。" },
    ] },
  ];
}
