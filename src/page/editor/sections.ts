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
  labels?: Record<string, string>;
  addLabel?: string;
}

export interface Section {
  title: string;
  desc?: string;
  note?: string;
  fields: SectionField[];
}

/** 生成当前选中图层的表单分区。 */
export function buildSections(provider: boolean, protocol: PageProtocol | undefined, mode: string | undefined, summary: PageObject,
  rotation?: string, messageFormat?: string, handoff: PageObject = {}): Section[] {
  const notResponses = protocol !== undefined && protocol !== "responses";
  const bool = (path: string[], label: string, hint: string, extra: Partial<SectionField> = {}): SectionField =>
    ({ type: "bool", path, label, hint, ...extra });
  const agent = handoff.mode === "agent";
  const summarizeOnRotation = handoff.enabled ? !agent : rotation && rotation !== "off";
  const requestLimit = handoff.requestThreshold === undefined && handoff.handoffRequests !== undefined ? "handoffRequests" : "requestThreshold";
  const tokenLimit = handoff.tokenThreshold === undefined && handoff.handoffTokens !== undefined ? "handoffTokens" : "tokenThreshold";
  const useModel = mode === "model" || summarizeOnRotation;
  const defaultCurrent = !(summary.model || summary.provider);
  const useCurrent = summary.useCurrentModel ?? defaultCurrent;
  const modelFields: SectionField[] = [
    bool(["summary", "useCurrentModel"], "压缩模型", "", { def: defaultCurrent, rerender: true, labels: { true: "本模型", false: "其他模型" } }),
    ...(!useCurrent ? [
      { type: "providerRef", path: ["summary", "provider"], label: "压缩供应商", rerender: true },
      { type: "summaryModel", path: ["summary", "model"], label: "模型别名或 ID" },
    ] : []),
  ];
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
    { title: "压缩策略", fields: [
      { type: "int", path: ["maxMessages"], label: "消息数上限", min: 0, max: 100000, def: 0, hint: "0 关闭消息数限制。" },
      { type: "select", path: ["compactionMode"], label: "消息超限后", rerender: true, def: "按顺序尝试",
        options: provider && notResponses && mode !== "responses" ? ["off", "model", "pack"] : ["off", "responses", "model", "pack"],
        labels: { off: "关闭", responses: "Responses 原生压缩", model: "使用模型压缩", pack: "本地打包（pack）" } },
      ...(messageFormat !== undefined ? [
        { type: "select", path: ["messageLimitFormat"], label: "消息压缩格式", options: ["line", "dialogue"], labels: { line: "单行摘要", dialogue: "对话" } },
      ] : []),
      { type: "int", path: ["maxRequests"], label: "调用次数上限", min: 0, max: 100000, def: 0, hint: "同供应商的压缩调用计入次数，0 关闭轮换。" },
      { type: "select", path: ["sessionRotationFormat"], label: "调用次数超限后", rerender: true, def: "off",
        options: ["off", "dialogue", "newSession", ...(rotation === "line" ? ["line"] : [])],
        labels: { off: "仅轮换会话 ID", dialogue: "压缩并重建短对话", newSession: "总结后开启新会话", line: "单行摘要" } },
      ...(useModel ? modelFields : []),
      ...(mode !== "off" || summarizeOnRotation ? [
        { type: "ratio", path: ["compactionTargetRatio"], label: "压缩目标比例", min: 0, max: 1, def: 0.5 },
        { type: "ratio", path: ["maxRetainedRatio"], label: "强制压缩阈值", min: 0, max: 1, hint: "保留比例超过此值时强制压缩历史，保留当前用户指令。" },
        ...(!mode ? [bool(["enablePack"], "启用 pack", "所有压缩方式失败时返回 422。", { def: true })] : []),
        bool(["compactionNotice"], "压缩提示", "", { def: false }),
      ] : []),
      bool(["sessionRotationNotice"], "会话 ID 轮换提示", "", { def: false }),
      { type: "prompt", path: ["postCompactionInput"], label: "追加用户输入", wide: true, customPrefill: DEFAULT_POST_COMPACTION_INPUT,
        hint: `内置内容为“${DEFAULT_POST_COMPACTION_INPUT}”。自定义内容按原文发送。` },
      { type: "events", path: ["postCompactionEvents"], label: "追加时机", wide: true,
        hint: "每次请求最多追加一次。用户新指令触发压缩或仍有工具结果待返回时跳过追加。" },
      ...(mode !== "off" ? [{ type: "prompt", path: ["contextWindowPrompt"], label: "节约上下文提示词", wide: true, customPrefill: CONTEXT_WINDOW_PROMPT,
        hint: "仅在消息数上限大于 0 时生效。自定义提示词中的 {n} 会替换为该上限。" }] : []),
    ] },
    { title: "自动接续", desc: "接近上游会话限制时自动轮换 session ID，并复用客户端历史继续请求。", fields: [
      bool(["handoff", "enabled"], "启用自动接续", "调用次数与 token 阈值至少填写一项，先到的阈值生效。", { def: false, rerender: true }),
      { type: "select", path: ["handoff", "mode"], label: "接续模式", options: notResponses ? ["summary"] : ["summary", "agent"],
        labels: { summary: "独立摘要", agent: "Agent 主动交接" }, def: "summary", rerender: true,
        hint: "独立摘要在接续时调用压缩模型。Agent 在正常回复末尾附上交接记录，插件在本地保存。" },
      { type: "int", path: ["handoff", requestLimit], label: "调用次数阈值", min: 1, max: 100000,
        hint: "例如 80。按上游模型调用累计，工具往返会继续计数。完成指定次数后，在下一次请求前接续。" },
      { type: "int", path: ["handoff", tokenLimit], label: "输入 token 阈值", min: 1, max: 100000000,
        hint: "例如 200000。Responses 优先使用上次输入用量加新增历史估算值，缺少用量时按历史估算。" },
      ...(agent ? [
        { type: "int", path: ["handoff", "prepareRequests"], label: "开始准备的调用序号", min: 1, max: 99999,
          hint: "须小于调用次数阈值。留空时在最后一次允许的调用中请求交接，Agent 等待工具结果齐全后准备和接续。" },
        { type: "int", path: ["handoff", "prepareTokens"], label: "开始准备的 token 数", min: 1, max: 99999999,
          hint: "须小于输入 token 阈值，默认为该阈值的 90%。" },
      ] : [bool(["handoff", "waitForToolCompletion"], "等待工具完成", "有未配对的工具调用和结果时延后接续。", { def: true })]),
      { type: "select", path: ["handoff", "fallback"], label: "交接内容不可用时", options: ["pack"], labels: { pack: "本地 pack 压缩" }, def: "pack", hint: "在本地打包可合并的历史，保留当前输入和工具边界。" },
    ] },
    ...(!mode || useModel ? [{ title: "摘要", fields: [
      ...(!mode ? [bool(["summary", "enabled"], "消息超限时启用摘要", "", { def: true })] : []),
      ...(!useModel ? modelFields : []),
      { type: "int", path: ["summary", "timeoutMs"], label: "摘要超时（ms）", min: 0, def: 25000 },
      { type: "int", path: ["summary", "maxTokens"], label: "摘要输出 token 上限", min: 0, def: 2048, hint: "0 表示不限制，由上游决定。" },
      { type: "int", path: ["summary", "maxInputChars"], label: "摘要输入字符上限", min: 0, def: 200000, hint: "0 为不限。" },
      { type: "textarea", path: ["summary", "prompt"], label: "摘要提示词", wide: true, rows: 4, hint: "留空使用内置提示词。" },
    ] }] : []),
    ...(!mode || mode === "responses" ? [{ title: "Responses 原生压缩", note: notResponses ? "仅 responses 协议生效。" : "", fields: [
      ...(!mode ? [bool(["responses", "enabled"], "启用原生压缩", "关闭后直接进入摘要。", { def: true })] : []),
      { type: "int", path: ["responses", "timeoutMs"], label: "单次尝试超时（ms）", min: 0, def: 25000, hint: "0 为不限。" },
      { type: "int", path: ["responses", "maxInputChars"], label: "历史前缀字符上限", min: 0, def: 2000000, hint: "0 为不限。" },
    ] }] : []),
    { title: "搜索与传输", fields: [
      bool(["enableSearch"], "通用搜索", "向 Magpie 注册搜索能力，支持 responses 和 anthropic。", { def: false, disabled: protocol === "chat" }),
      bool(["enableAlphaSearch"], "Alpha 搜索", "仅 responses；宿主可能不转发，详见 README。", { def: false, disabled: notResponses }),
      bool(["enableWebSocket"], "WebSocket 传输", "仅 responses；上游推理改用 Responses WebSocket（文本帧 response.create），失败按回退策略重试。", { def: false, disabled: notResponses }),
      bool(["enableImageReadTool"], "将用户图片转为工具结果", "上游需支持 view_image 返回图片。", { def: false }),
    ] },
    { title: "诊断与存储", desc: "诊断日志与对话状态目录。", fields: [
      bool(["diagnostics"], "诊断日志", "将请求结构和压缩结果写入独立服务日志，不记录正文或凭据。显式启动时查看服务终端输出；自动启动不写入 Magpie 日志，排查时请手动运行 pnpm run service。", { def: false }),
      { type: "text", path: ["stateDir"], label: "状态目录", wide: true, hint: "存放对话状态，每个供应商需使用独立目录；同一供应商的后续账号自动使用子目录。留空使用默认位置。" },
    ] },
  ];
}
