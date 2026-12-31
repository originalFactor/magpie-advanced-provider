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
  selected?: string[];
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
export function buildSections(provider: boolean, protocols: PageProtocol[], config: PageObject): Section[] {
  const notResponses = provider && !protocols.includes("responses");
  const bool = (path: string[], label: string, hint: string, extra: Partial<SectionField> = {}): SectionField =>
    ({ type: "bool", path, label, hint, ...extra });
  const { summary, compactionMode, sessionRotationFormat: rotation, messageLimitFormat: messageFormat } = config;
  const summarizeOnRotation = rotation && rotation !== "off";
  const modes = L.asList(compactionMode);
  const options = notResponses && !(modes.length === 1 && modes[0] === "responses") ? ["model", "pack"] : ["responses", "model", "pack"];
  const enabled: Record<string, boolean | undefined> = { responses: config.responses.enabled, model: summary.enabled, pack: config.enablePack };
  const selected = options.filter(id => compactionMode === undefined
    ? enabled[id] !== false : modes.includes(id));
  const useModel = selected.includes("model") || summarizeOnRotation;
  const remote = useModel || selected.includes("responses");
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
    bool(["enableSearch"], "通用搜索", "启用 Responses 原生搜索与 Anthropic 工具搜索。", { def: false, disabled: provider && protocols.every((p) => p === "chat") }),
    bool(["enableImageReadTool"], "将用户图片转为工具结果", "上游需支持 view_image 返回图片。", { def: false }),
  ]);
  const cache = group("缓存与刷新", [
    { type: "int", path: ["modelCacheHours"], label: "模型列表（小时）", min: 0, max: 8760, def: 24 },
    { type: "int", path: ["balanceCacheMinutes"], label: "余额（分钟）", min: 0, max: 525600, def: 30, hint: "概览页活跃时每 30 秒查询一次。" },
  ], "缓存重启后可用。查询时先返回过期快照，再后台刷新。0 关闭成功结果缓存。连续失败退避 1–30 分钟，配置页主动刷新可立即重试。");
  return [
    section("基本", "server", provider ? [
      group("供应商信息", [
        { type: "identity", path: ["id"], label: "供应商 ID" },
        { type: "text", path: ["name"], label: "显示名称", hint: "默认使用供应商 ID。" },
        bool(["enabled"], "启用", "关闭后停止注册，数据保留。", { def: true }),
      ]),
      group("接入地址", [
        { type: "urls", path: ["baseURL"], label: "Base URL", wide: true, addLabel: "添加备用地址", placeholder: "https://example.com/v1", hint: "API 根地址，多个地址按顺序故障转移。" },
      ]),
      group("配置继承", [
        { type: "templates", path: ["templates"], label: "引用模板", wide: true, hint: "按顺序覆盖默认模板，自身配置优先。" },
      ]),
    ] : [capabilities, cache]),
    ...(provider ? [
      section("账号与密钥", "key", [
        group("账号与密钥", [
          { type: "keyConfig", path: ["key"], label: "API key / 账号池", wide: true },
        ], "先在「余额与签到」选择方式，再为账号绑定凭据。"),
      ]),
      section("模型", "database", [
        group("模型来源", [{ type: "models", path: ["models"], label: "模型列表", wide: true }]),
        capabilities,
      ]),
    ] : []),
    section("余额与签到", "wallet", [
      group("余额查询", [
        { type: "balance", path: ["balance"], label: "余额显示", def: L.balanceChoice(true), hint: `默认设置为${L.BALANCE_SPECS[L.balanceChoice(true)].name}。` },
        bool(["balanceUseWafer"], "通过 wafer-ts 查询余额", "开启后忽略固定请求头，AnyRouter 会先获取动态 Cookie。", { def: false }),
      ]),
      group("自动签到", [
        { type: "checkin", path: ["checkin"], label: "签到方式", wide: true, hint: "可从默认模板和引用模板继承，凭据通过账号的 cred 绑定。" },
        { type: "cron", path: ["checkinCron"], label: "签到 Cron", def: L.checkinCron.defaultExpression, wide: true, hint: "按服务本地时间执行，错过不补，失败不重试。" },
      ]),
    ]),
    section("连接", "link", [
      group("代理", [
        { type: "select", path: ["proxy", "mode"], label: "使用代理", def: "system", rerender: true,
          options: ["direct", "system", "magpie", "custom"],
          labels: { direct: "直连", system: "系统代理", magpie: "Magpie 代理", custom: "自定义 HTTP 代理" },
          hint: "应用于本供应商的推理、压缩、模型列表、余额与签到，包含 WebSocket。" },
        ...(config.proxy?.mode === "custom" ? [{ type: "secret", path: ["proxy", "url"], label: "HTTP 代理地址", wide: true,
          placeholder: "http://127.0.0.1:7890", hint: "支持 HTTP(S) 代理，可填写 http://用户名:密码@主机:端口。" }] : []),
      ]),
      group("传输与安全", [
        bool(["enableWebSocket"], "WebSocket 传输", "仅支持 Responses 上游推理。", { def: false, disabled: notResponses }),
        { type: "int", path: ["timeoutMs"], label: "静默超时（ms）", min: 0, def: 120000, hint: "两个事件之间的最长等待，0 为不限。" },
        bool(["http1Only"], "强制 HTTP/1.1", "仅对本供应商生效。", { def: false }),
        bool(["useCodexTls"], "使用 Codex TLS 指纹", "HTTP 与 WSS 均遵循本供应商的代理设置；与 Codex 请求头开关分别设置。", { def: false }),
        bool(["rejectUnauthorized"], "校验 HTTPS 证书", "关闭后跳过证书校验，仅用于自签名环境。", { def: true }),
      ]),
      group("失败重试", [
        { type: "int", path: ["retry", "sameKeyRetries"], label: "同一密钥重试次数", min: 0, max: 20, def: 0, hint: "单账号与账号池共用，0 关闭。" },
        { type: "int", path: ["retry", "pool", "switchKeyRetries"], label: "池内切换密钥次数", min: 0, max: 20, hint: "默认尝试全部密钥，0 只用当前密钥。" },
        { type: "int", path: ["retry", "initialDelayMs"], label: "首次退避（ms）", min: 0, max: 600000, def: 500, hint: "第 n 次重试等待 min(最大退避, 首次退避 × 2^(n-1))。" },
        { type: "int", path: ["retry", "maxDelayMs"], label: "最大退避（ms）", min: 0, max: 600000, def: 30000, hint: "单次等待上限，Retry-After 同样受限。" },
      ], "网络异常、408、429 或 5xx 触发指数退避。"),
      { title: "按账号类型覆盖重试次数", optional: true, fields: [
        { type: "int", path: ["retry", "maxRetries"], label: "单账号重试次数", min: 0, max: 20 },
        { type: "int", path: ["retry", "pool", "sameKeyRetries"], label: "池内原地重试次数", min: 0, max: 20 },
      ], desc: "独立设置优先于通用次数。" },
      ...(provider ? [cache] : []),
    ]),
    section("请求", "braces", [
      group("请求处理", [
        bool(["useCodexHeaders"], "使用 Codex 风格的请求", "生成 Codex 请求头与客户端身份，补齐 Responses 字段。", { def: false }),
        bool(["stripSubagent"], "剥离子代理特征", "清理子代理标记，每个子线程使用独立会话。", { def: false }),
        bool(["diagnostics"], "诊断日志", "记录缓存命中、压缩结果与耗时；插件启动时用 magpie log -f 查看。", { def: false }),
        { type: "headers", path: ["headers"], label: "固定请求头", wide: true, hint: "按默认模板、引用模板、供应商顺序覆盖，经过 wafer-ts 时忽略。" },
      ]),
      group("扩展字段透传", [
        { type: "gateway", path: ["gateway", "headers"], label: "请求头透传策略" },
        { type: "gateway", path: ["gateway", "body"], label: "请求体透传策略" },
      ], "白名单和黑名单仅用于同协议请求，宽松模式允许跨协议透传。"),
    ]),
    section("压缩策略", "settings", [
      group("消息与会话上限", [
        { type: "int", path: ["maxMessages"], label: "消息数上限", min: 0, max: 100000, def: 0, hint: "0 关闭消息数限制。" },
        { type: "methods", path: ["compactionMode"], label: "消息超限后", options, selected,
          labels: { responses: "原生压缩", model: "模型摘要", pack: "本地打包" },
          hint: "按列表顺序尝试勾选的方式，全部取消即关闭。" },
        ...(messageFormat !== undefined ? [
          { type: "select", path: ["messageLimitFormat"], label: "消息压缩格式", options: ["line", "dialogue"], labels: { line: "单行摘要", dialogue: "对话" } },
        ] : []),
        { type: "intRange", path: ["maxRequests"], label: "调用次数上限", min: 0, max: 100000, def: 0, hint: "0 关闭轮换；只填左侧为固定上限，左右都填则在区间内随机抽取。" },
        { type: "select", path: ["sessionRotationFormat"], label: "调用次数超限后", rerender: true, def: "off",
          options: ["off", "dialogue", "newSession", ...(rotation === "line" ? ["line"] : [])],
          labels: { off: "仅轮换会话 ID", dialogue: "压缩并重建短对话", newSession: "总结后开启新会话", line: "单行摘要" } },
      ]),
      group("压缩与提示", [
        ...(selected.length > 0 || summarizeOnRotation ? [
          { type: "ratio", path: ["compactionTargetRatio"], label: "压缩目标比例", min: 0, max: 1, def: 0.5 },
          { type: "ratio", path: ["maxRetainedRatio"], label: "强制压缩阈值", min: 0, max: 1, hint: "保留比例超过此值时强制压缩。" },
          ...(remote ? [{ type: "int", path: ["compactionTimeoutMs"], label: "压缩超时（ms）", min: 0,
            def: summary.timeoutMs ?? config.responses.timeoutMs ?? 25000, hint: "原生压缩和模型摘要每次尝试的静默超时，0 为不限。" }] : []),
          bool(["compactionNotice"], "压缩提示", "", { def: false }),
        ] : []),
        bool(["sessionRotationNotice"], "会话 ID 轮换提示", "", { def: false }),
      ]),
      group("提示词与追加输入", [
        { type: "prompt", path: ["postCompactionInput"], label: "追加用户输入", wide: true, customPrefill: DEFAULT_POST_COMPACTION_INPUT,
          hint: `内置内容为“${DEFAULT_POST_COMPACTION_INPUT}”，自定义内容按原文发送。` },
        { type: "events", path: ["postCompactionEvents"], label: "追加时机", wide: true,
          hint: "每次请求最多追加一次，新指令触发压缩或仍有工具结果待返回时跳过。" },
        ...(selected.length > 0 ? [{ type: "prompt", path: ["contextWindowPrompt"], label: "节约上下文提示词", wide: true, customPrefill: CONTEXT_WINDOW_PROMPT,
          hint: "仅在消息数上限大于 0 时生效，{n} 会替换为该上限。" }] : []),
      ]),
      ...(useModel ? [group("模型摘要", [
        ...modelFields,
        { type: "int", path: ["summary", "maxTokens"], label: "摘要输出 token 上限", min: 0, def: 2048, hint: "0 为不限，由上游决定。" },
        { type: "int", path: ["summary", "maxInputChars"], label: "摘要输入字符上限", min: 0, def: 200000, hint: "0 为不限。" },
        { type: "textarea", path: ["summary", "prompt"], label: "摘要提示词", wide: true, rows: 4, hint: "留空使用内置提示词。" },
      ])] : []),
    ]),
  ];
}
