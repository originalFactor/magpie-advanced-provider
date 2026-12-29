// 默认模板、命名模板和供应商共享分区与字段定义。
import type { IconName } from "./icons.ts";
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
  icon: IconName;
  groups: FieldGroup[];
}

interface FieldGroup {
  title: string;
  desc?: string;
  optional?: boolean;
  fields: SectionField[];
}

/** 生成当前选中图层的表单分区。 */
export function buildSections(provider: boolean, protocols: PageProtocol[], mode: string | undefined, summary: PageObject,
  rotation?: string, messageFormat?: string): Section[] {
  const notResponses = provider && !protocols.includes("responses");
  const bool = (path: string[], label: string, hint: string, extra: Partial<SectionField> = {}): SectionField =>
    ({ type: "bool", path, label, hint, ...extra });
  const summarizeOnRotation = rotation && rotation !== "off";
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
  const section = (title: string, icon: IconName, groups: FieldGroup[]): Section => ({ title, icon, groups });
  const group = (title: string, fields: SectionField[], desc?: string): FieldGroup => ({ title, fields, desc });
  const capabilities = group("模型能力", [
    bool(["enableSearch"], "通用搜索", "支持 Responses 原生搜索和 Anthropic 工具搜索。", { def: false, disabled: provider && protocols.every((p) => p === "chat") }),
    bool(["enableImageReadTool"], "将用户图片转为工具结果", "上游需支持 view_image 返回图片。", { def: false }),
  ]);
  const cache = group("缓存与刷新", [
    { type: "int", path: ["modelCacheHours"], label: "模型列表（小时）", min: 0, max: 8760, def: 24 },
    { type: "int", path: ["balanceCacheMinutes"], label: "余额（分钟）", min: 0, max: 525600, def: 30, hint: "概览页活跃时每 30 秒直接查询余额，手动刷新也会即时查询。" },
  ], "设为 0 时关闭定时刷新，改为查询时更新。");
  return [
    section("基本", "server", provider ? [
      group("供应商信息", [
        { type: "identity", path: ["id"], label: "供应商 ID" },
        { type: "text", path: ["name"], label: "显示名称", hint: "默认使用供应商 ID。" },
        bool(["enabled"], "启用", "关闭后不再注册，数据保留。", { def: true }),
      ]),
      group("接入地址", [
        { type: "urls", path: ["baseURL"], label: "Base URL", wide: true, addLabel: "添加备用地址", placeholder: "https://example.com/v1", hint: "API 根地址（如 /v1），多个地址按顺序故障转移。" },
      ]),
      group("配置继承", [
        { type: "templates", path: ["templates"], label: "引用模板", wide: true, hint: "按顺序覆盖默认模板，供应商自身优先。" },
      ]),
    ] : [capabilities, cache]),
    ...(provider ? [
      section("账号与密钥", "key", [
        group("账号与密钥", [
          { type: "keyConfig", path: ["key"], label: "API key / 账号池", wide: true },
        ], "每个账号或账号池独立注册。先在「余额与签到」选择方式，再为账号绑定凭据。"),
      ]),
      section("模型", "database", [
        group("模型来源", [{ type: "models", path: ["models"], label: "模型列表", wide: true }]),
        capabilities,
      ]),
    ] : []),
    section("余额与签到", "wallet", [
      group("余额查询", [
        { type: "balance", path: ["balance"], label: "余额显示", def: L.balanceChoice(true), hint: `默认设置为${L.BALANCE_SPECS[L.balanceChoice(true)].name}。` },
        bool(["balanceUseWafer"], "通过 wafer-ts 查询余额", "开启后忽略固定请求头。AnyRouter 开启后会先访问首页获取动态 Cookie。", { def: false }),
      ]),
      group("自动签到", [
        { type: "checkin", path: ["checkin"], label: "签到方式", wide: true, hint: "签到策略可从默认模板和引用模板继承。签到凭据需通过每个 API key 对象的 cred 单独绑定，有凭据的账号参与签到。" },
        { type: "cron", path: ["checkinCron"], label: "签到 Cron", def: L.checkinCron.defaultExpression, wide: true, hint: "独立服务后台调度；配置签到方式及账号或池外层 cred 即启用。点击各项选择时间，或填写五段表达式。按服务本地时间执行，错过不补，失败不重试。" },
      ]),
    ]),
    section("连接", "link", [
      group("传输与安全", [
        bool(["enableWebSocket"], "WebSocket 传输", "仅支持 Responses 上游推理。", { def: false, disabled: notResponses }),
        { type: "int", path: ["timeoutMs"], label: "静默超时（ms）", min: 0, def: 120000, hint: "两个事件之间的最长等待，0 为不限。" },
        bool(["http1Only"], "强制 HTTP/1.1", "仅对本供应商生效。", { def: false }),
        bool(["rejectUnauthorized"], "校验 HTTPS 证书", "关闭会跳过证书校验，仅用于自签名的开发环境。", { def: true }),
      ]),
      group("失败重试", [
        { type: "int", path: ["retry", "sameKeyRetries"], label: "同一密钥重试次数", min: 0, max: 20, def: 0, hint: "单账号和账号池共用，0 关闭原地重试。" },
        { type: "int", path: ["retry", "pool", "switchKeyRetries"], label: "池内切换密钥次数", min: 0, max: 20, hint: "默认尝试全部密钥，0 只用当前密钥。" },
        { type: "int", path: ["retry", "initialDelayMs"], label: "首次退避（ms）", min: 0, max: 600000, def: 500, hint: "第 n 次重试等待 min(最大退避, 首次退避 × 2^(n-1))。" },
        { type: "int", path: ["retry", "maxDelayMs"], label: "最大退避（ms）", min: 0, max: 600000, def: 30000, hint: "单次等待上限；Retry-After 也受此限制。" },
      ], "网络异常、408、429 或 5xx 触发指数退避。账号池先重试当前密钥，再切换密钥。"),
      { title: "按账号类型覆盖重试次数", optional: true, fields: [
        { type: "int", path: ["retry", "maxRetries"], label: "单账号重试次数", min: 0, max: 20 },
        { type: "int", path: ["retry", "pool", "sameKeyRetries"], label: "池内原地重试次数", min: 0, max: 20 },
      ], desc: "独立设置优先于通用次数，包括从模板继承的独立设置。" },
      ...(provider ? [cache] : []),
    ]),
    section("请求", "braces", [
      group("请求处理", [
        bool(["useCodexHeaders"], "使用 Codex 风格的请求", "同步生成 Codex 请求头、客户端身份和轮次元数据，补齐 Responses 请求字段。", { def: false }),
        bool(["stripSubagent"], "剥离子代理特征", "清理请求头、正文和消息中的子代理标记，每个子线程使用独立会话 ID。", { def: false }),
        bool(["diagnostics"], "诊断日志", "记录缓存命中、压缩结果、推理状态和耗时。插件启动时用 magpie log -f 查看，手动启动时输出到 stderr。", { def: false }),
        { type: "headers", path: ["headers"], label: "固定请求头", wide: true, hint: "按默认模板、引用模板、供应商顺序覆盖，经过 wafer-ts 时忽略。认证使用密钥。" },
      ]),
      group("扩展字段透传", [
        { type: "gateway", path: ["gateway", "headers"], label: "请求头透传策略" },
        { type: "gateway", path: ["gateway", "body"], label: "请求体透传策略" },
      ], "白名单和黑名单仅用于同协议请求。宽松模式允许跨协议透传，忽略名单。"),
    ]),
    section("压缩策略", "settings", [
      group("消息与会话上限", [
        { type: "int", path: ["maxMessages"], label: "消息数上限", min: 0, max: 100000, def: 0, hint: "0 关闭消息数限制。" },
        { type: "select", path: ["compactionMode"], label: "消息超限后", rerender: true, def: "按顺序尝试",
          options: provider && notResponses && mode !== "responses" ? ["off", "model", "pack"] : ["off", "responses", "model", "pack"],
          labels: { off: "关闭", responses: "Responses 原生压缩", model: "使用模型压缩", pack: "本地打包（pack）" } },
        ...(messageFormat !== undefined ? [
          { type: "select", path: ["messageLimitFormat"], label: "消息压缩格式", options: ["line", "dialogue"], labels: { line: "单行摘要", dialogue: "对话" } },
        ] : []),
        { type: "intRange", path: ["maxRequests"], label: "调用次数上限", min: 0, max: 100000, def: 0, hint: "同供应商的压缩调用计入次数，0 关闭轮换。只填左侧为固定上限；左右都填则在 [最小, 最大] 间为每次轮换随机抽取上限。" },
        { type: "select", path: ["sessionRotationFormat"], label: "调用次数超限后", rerender: true, def: "off",
          options: ["off", "dialogue", "newSession", ...(rotation === "line" ? ["line"] : [])],
          labels: { off: "仅轮换会话 ID", dialogue: "压缩并重建短对话", newSession: "总结后开启新会话", line: "单行摘要" } },
      ]),
      group("压缩与提示", [
        ...(mode !== "off" || summarizeOnRotation ? [
          { type: "ratio", path: ["compactionTargetRatio"], label: "压缩目标比例", min: 0, max: 1, def: 0.5 },
          { type: "ratio", path: ["maxRetainedRatio"], label: "强制压缩阈值", min: 0, max: 1, hint: "保留比例超过此值时强制压缩历史，保留当前用户指令。" },
          ...(!mode ? [bool(["enablePack"], "启用 pack", "所有压缩方式失败时返回 422。", { def: true })] : []),
          bool(["compactionNotice"], "压缩提示", "", { def: false }),
        ] : []),
        bool(["sessionRotationNotice"], "会话 ID 轮换提示", "", { def: false }),
      ]),
      group("提示词与追加输入", [
        { type: "prompt", path: ["postCompactionInput"], label: "追加用户输入", wide: true, customPrefill: DEFAULT_POST_COMPACTION_INPUT,
          hint: `内置内容为“${DEFAULT_POST_COMPACTION_INPUT}”。自定义内容按原文发送。` },
        { type: "events", path: ["postCompactionEvents"], label: "追加时机", wide: true,
          hint: "每次请求最多追加一次。用户新指令触发压缩或仍有工具结果待返回时跳过追加。" },
        ...(mode !== "off" ? [{ type: "prompt", path: ["contextWindowPrompt"], label: "节约上下文提示词", wide: true, customPrefill: CONTEXT_WINDOW_PROMPT,
          hint: "仅在消息数上限大于 0 时生效。自定义提示词中的 {n} 会替换为该上限。" }] : []),
      ]),
    ]),
    ...(!mode || useModel || mode === "responses" ? [section("压缩方式", "zap", [
      ...(!mode || useModel ? [group("模型摘要", [
        ...(!mode ? [bool(["summary", "enabled"], "消息超限时启用摘要", "", { def: true })] : []),
        ...modelFields,
        { type: "int", path: ["summary", "timeoutMs"], label: "摘要超时（ms）", min: 0, def: 25000 },
        { type: "int", path: ["summary", "maxTokens"], label: "摘要输出 token 上限", min: 0, def: 2048, hint: "0 表示不限制，由上游决定。" },
        { type: "int", path: ["summary", "maxInputChars"], label: "摘要输入字符上限", min: 0, def: 200000, hint: "0 为不限。" },
        { type: "textarea", path: ["summary", "prompt"], label: "摘要提示词", wide: true, rows: 4, hint: "留空使用内置提示词。" },
      ])] : []),
      ...(!mode || mode === "responses" ? [group("Responses 原生压缩", [
        ...(!mode ? [bool(["responses", "enabled"], "启用原生压缩", "关闭后直接进入摘要。", { def: true })] : []),
        { type: "int", path: ["responses", "timeoutMs"], label: "单次尝试超时（ms）", min: 0, def: 25000, hint: "0 为不限。" },
        { type: "int", path: ["responses", "maxInputChars"], label: "历史前缀字符上限", min: 0, def: 2000000, hint: "0 为不限。" },
      ], notResponses ? "仅对 Responses 协议生效。" : undefined)] : []),
    ])] : []),
  ];
}
