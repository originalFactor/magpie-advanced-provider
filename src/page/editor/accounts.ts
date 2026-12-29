// 账号凭据绑定：签到预设与余额方式决定 cred / balance_key 的输入方式；账号卡片里的签到按钮。
import { defineComponent, ref, type PropType, type VNode } from "vue";
import { h } from "./vnode.ts";
import { SecretInput } from "./fields.ts";
import { pageFetch, chrome, token, showStatus, touch, refreshMain, dirtyNow, uniqueName, isObj, state } from "./runtime.ts";
import { Button } from "./components/ui/button.ts";
import { Badge } from "./components/ui/badge.ts";
import { Input } from "./components/ui/input.ts";
import { Textarea } from "./components/ui/textarea.ts";
import { NativeSelect } from "./components/ui/native-select.ts";
import { cn } from "./lib/utils.ts";
import Icon from "./icons.ts";
import type { FormCtx } from "./form.ts";

const L = globalThis.AutocompactLogic;

type CredentialSpec = { title: string } & (PagePreset["credential"] | { mode: "none" | "free"; hint?: string });

const presetTitle = (preset: PagePreset) => `${preset.name}（${preset.description}）`;
const customOrLegacy = (value: PageObject | undefined) => value?.type === "code" || value?.type === "upload" || value?.type === "module";

function credSpec(checkin: unknown, preset?: PagePreset): CredentialSpec {
  if (!isObj(checkin)) return { mode: "none", title: "未启用" };
  if (preset) return { ...preset.credential, title: presetTitle(preset) };
  if (customOrLegacy(checkin)) return { mode: "free", title: "自定义签到", hint: "ctx.credential 保留 cred 原文。去除首尾空白后与全局账号 ID 相同，脚本即可使用 ctx.telegram。" };
  return { mode: "free", title: "签到预设" };
}

function credSummary(spec: CredentialSpec): string {
  return spec.mode === "none" ? "未启用，无需填写 cred。"
    : `${spec.title}，${spec.mode === "login" ? "cred 填写登录账号和口令。" : spec.mode === "token" ? `cred 填写${spec.label}。`
      : spec.hint ? "账号或池外层的 cred 可填 Telegram 账号 ID，也可按脚本需要填写凭据。" : "请先选择有效预设。"}`;
}

function bindingHead(title: string, tag: string, required = false): VNode {
  return h("div", { class: "binding-head" }, h("span", { class: "inline-title" }, title), h(Badge, { variant: required ? "default" : "secondary", class: "tag" }, tag));
}

/** cred 绑定：按 mode 呈现令牌/登录 JSON 输入；token 模式直接写原文。 */
export const CredentialBinding = defineComponent({
  name: "CredentialBinding",
  props: {
    get: { type: Function as PropType<() => string | undefined>, required: true },
    set: { type: Function as PropType<(value?: string) => void>, required: true },
    label: { type: String, required: true },
    spec: { type: Object as PropType<CredentialSpec>, required: true },
    telegramIds: { type: Array as PropType<string[]>, default: undefined },
  },
  setup(props) {
    const loginOf = () => {
      try { const parsed = JSON.parse(props.get() ?? ""); if (isObj(parsed) && (Object.hasOwn(parsed, "username") || Object.hasOwn(parsed, "secret"))) return parsed; } catch { /* 非 JSON 时按原文处理 */ }
      return undefined;
    };
    const setLogin = (patch: { username?: string; secret?: string }) => props.set(JSON.stringify({ username: "", secret: "", ...loginOf(), ...patch }));
    return () => {
      const spec = props.spec;
      if (spec.mode === "none" && props.get() === undefined) return null;
      const value = props.get(), login = loginOf();
      const mode = spec.mode === "free" ? (login ? "login" : "token") : spec.mode === "login" ? "login" : "token";
      const selected = typeof value === "string" && props.telegramIds?.includes(value.trim()) ? value.trim() : "";
      const telegram = props.telegramIds?.length ? h(NativeSelect, { "aria-label": `${props.label} 选择 Telegram 账号`, value: selected, onChange: (e: Event) => { props.set((e.target as HTMLSelectElement).value || undefined); touch(); } },
        h("option", { value: "" }, "手动填写"), props.telegramIds.map((id) => h("option", { value: id }, id))) : null;
      const body = mode === "login"
        ? h("div", { class: "model-grid", role: "group", "aria-label": spec.mode === "login" ? spec.label : props.label },
          h("label", { class: "inline" }, `${props.label} 用户名`, h(Input, { type: "text", value: login?.username ?? "", "aria-label": `${props.label} 用户名`, autocomplete: "off", spellcheck: "false",
            onInput: (e: Event) => { setLogin({ username: (e.target as HTMLInputElement).value }); touch(); } })),
          h(SecretInput, { label: `${props.label} 登录口令`, modelValue: login?.secret, onInput: (next: string) => setLogin({ secret: next }) }))
        : h(SecretInput, { label: props.label, modelValue: value, caption: spec.mode === "token" ? `${props.label}（${spec.label}）` : undefined, placeholder: spec.mode === "token" ? spec.placeholder : undefined, onInput: (next: string) => { props.set(next); touch(); } });
      const warn = spec.mode === "none" ? "签到未启用，该 cred 暂不使用。"
        : spec.mode === "login" && value !== undefined && value !== "" && !login ? "当前 cred 不是账号登录 JSON；填写用户名或口令后将覆盖原值。"
          : spec.mode === "token" && login ? "当前 cred 是账号登录 JSON，与所选预设不匹配；编辑后将替换为令牌。" : null;
      const hint = spec.hint ?? (spec.mode === "token" ? "每个账号单独签到，凭据失效后需手动更新。" : null);
      return h("div", { class: "binding" },
        bindingHead(spec.mode === "login" ? "登录凭据 cred" : "签到凭据 cred", spec.title),
        telegram ? h("label", { class: "inline" }, "选择 Telegram 账号", telegram) : null,
        spec.mode === "free" ? h(NativeSelect, { "aria-label": `${props.label} 格式`, value: mode, onChange: (e: Event) => { if ((e.target as HTMLSelectElement).value === "login") setLogin({}); else props.set(""); touch(); } },
          h("option", { value: "token" }, props.telegramIds ? "令牌 / Cookie / Telegram 账号 ID" : "令牌 / Cookie"),
          h("option", { value: "login" }, "账号登录")) : null,
        body,
        warn ? h("p", { class: "hint warn" }, warn) : null,
        hint ? h("p", { class: "hint" }, hint) : null,
        h(Button, { variant: "link", size: "xs", class: "binding-clear", onClick: () => { props.set(undefined); touch(); } }, `清除 ${props.label}（使用默认凭据）`));
    };
  },
});

/** 余额令牌绑定：只有编辑时才重写 JSON，保留原文和附加元数据。 */
export const BalanceBinding = defineComponent({
  name: "BalanceBinding",
  props: {
    read: { type: Function as PropType<() => unknown>, required: true },
    write: { type: Function as PropType<(value?: string) => void>, required: true },
    label: { type: String, required: true },
    style: { type: String, required: true },
    note: String,
  },
  setup(props) {
    const spec = () => L.BALANCE_SPECS[props.style];
    const parsed = () => {
      const value = props.read();
      if (typeof value !== "string" || !value.trimStart().startsWith("{")) return undefined;
      try { const entry = JSON.parse(value); return isObj(entry) ? entry : undefined; } catch { return undefined; }
    };
    const writeKey = (next: string) => { const entry = parsed(); props.write(entry ? JSON.stringify({ ...entry, key: next }) : next); };
    const writeUserId = (next: string) => {
      const entry = parsed();
      if (!entry && next === "") return;
      const object: PageObject = { ...(entry ?? { key: typeof props.read() === "string" ? String(props.read()) : "" }) };
      if (next === "") delete object.user_id; else object.user_id = next;
      props.write(JSON.stringify(object));
    };
    return () => {
      const style = props.style;
      const unused = style === "none";
      const systemToken = !unused && !spec().fallbackToApiKey;
      if (unused && props.read() === undefined) return null;
      const entry = parsed(), key = entry ? entry.key : props.read();
      const text = typeof key === "string" ? key : JSON.stringify(key);
      const body = systemToken || entry
        ? h("div", { class: "model-grid" },
          h(SecretInput, { label: props.label, caption: `${props.label}（系统访问令牌）`, placeholder: "系统访问令牌", modelValue: text, onInput: writeKey }),
          h("label", { class: "inline" }, `${props.label} 用户 ID`, h(Input, { type: "text", inputmode: "numeric", pattern: "[0-9]*", value: entry?.user_id ?? "", placeholder: "可选，正整数", "aria-label": `${props.label} 用户 ID`, autocomplete: "off", spellcheck: "false",
            onInput: (e: Event) => { writeUserId((e.target as HTMLInputElement).value); touch(); } })))
        : h(SecretInput, { label: props.label, modelValue: text, placeholder: "留空使用 API key", onInput: (next: string) => { props.write(next); touch(); } });
      return h("div", { class: "binding" },
        bindingHead("余额令牌 balance_key", `${spec().name} · ${spec().tag}`, systemToken),
        body,
        h("p", { class: unused ? "hint warn" : "hint" }, spec().hint),
        props.note ? h("p", { class: "hint" }, props.note) : null,
        h(Button, { variant: "link", size: "xs", class: "binding-clear", onClick: () => { props.write(undefined); touch(); } }, systemToken ? `清除 ${props.label}` : `清除 ${props.label}（使用默认余额凭据）`));
    };
  },
});

/** 任意嵌套选项按实际类型编辑；对象键与数组位置不解析为路径，保留自定义字段。 */
export const ValueEditor = defineComponent({
  name: "ValueEditor",
  props: {
    read: { type: Function as PropType<() => PageObject[string]>, required: true },
    write: { type: Function as PropType<(value: PageObject[string]) => void>, required: true },
    label: { type: String, required: true },
  },
  setup(props) {
    const kindOf = (value: unknown) => (value === null ? "null" : Array.isArray(value) ? "array" : typeof value);
    const defaults: Record<string, unknown> = { string: "", number: 0, boolean: false, null: null, object: {}, array: [] };
    const types: Record<string, string> = { string: "文本", number: "数值", boolean: "布尔", null: "空值", object: "对象", array: "列表" };
    return () => {
      const value = props.read(), kind = kindOf(value);
      if (kind === "object" || kind === "array") {
        const entries: [string, unknown][] = kind === "array" ? (value as unknown[]).map((item, index) => [String(index), item]) : Object.entries(value as PageObject);
        const put = (key: string, next: unknown) => {
          const current = props.read();
          if (kind === "array") props.write((current as unknown[]).map((item, index) => String(index) === key ? next : item));
          else props.write(Object.fromEntries(Object.entries(current as PageObject).map(([name, item]) => [name, name === key ? next : item])));
        };
        const writeChild = (key: string, next: unknown) => { put(key, next); refreshMain(); touch(); };
        return h("div", { class: "value-editor stack" },
          ...entries.map(([key, item]) => {
            const childLabel = `${props.label}.${key}`;
            const name = kind === "array" ? h("span", { class: "inline-title grow" }, `第 ${Number(key) + 1} 项`)
              : h(Input, { type: "text", value: key, "aria-label": `${childLabel} 名称`, spellcheck: "false", onChange: (e: Event) => {
                const next = (e.target as HTMLInputElement).value;
                if (!next.trim() || (next !== key && Object.hasOwn(props.read() as PageObject, next))) { (e.target as HTMLInputElement).value = key; showStatus("名称不能为空或重复", "error"); return; }
                props.write(Object.fromEntries(Object.entries(props.read() as PageObject).map(([n, entry]) => [n === key ? next : n, entry]))); refreshMain(); touch();
              } });
            const type = h(NativeSelect, { "aria-label": `${childLabel} 类型`, value: kindOf(item), onChange: (e: Event) => { put(key, L.clone(defaults[(e.target as HTMLSelectElement).value])); refreshMain(); touch(); } },
              Object.entries(types).map(([id, text]) => h("option", { value: id }, text)));
            return h("div", { class: "value-entry stack" }, h("div", { class: "row" }, name, type,
              h(Button, { variant: "ghost", size: "icon-xs", class: "ghost-icon", "aria-label": `移除 ${childLabel}`, onClick: () => {
                if (kind === "array") props.write((props.read() as unknown[]).filter((_, index) => String(index) !== key));
                else props.write(Object.fromEntries(Object.entries(props.read() as PageObject).filter(([n]) => n !== key)));
                refreshMain(); touch();
              } }, h(Icon, { name: "close" }))), h(ValueEditor, { read: () => (props.read() as PageObject)[key], write: (next: unknown) => writeChild(key, next), label: childLabel }));
          }),
          h(Button, { variant: "ghost", size: "sm", class: "add-button", onClick: () => {
            if (kind === "array") props.write([...(props.read() as unknown[]), ""]);
            else props.write({ ...(props.read() as PageObject), [uniqueName("option", props.read() as PageObject)]: "" });
            refreshMain(); touch();
          } }, kind === "array" ? `添加 ${props.label} 列表项` : `添加 ${props.label} 字段`));
      }
      if (kind === "boolean") return h("div", { class: "value-editor stack" }, h(NativeSelect, { "aria-label": props.label, value: String(value), onChange: (e: Event) => { props.write((e.target as HTMLSelectElement).value === "true"); touch(); } },
        h("option", { value: "true" }, "是"), h("option", { value: "false" }, "否")));
      if (kind === "null") return h("div", { class: "value-editor stack" }, h("span", { class: "hint" }, "null"));
      if (kind === "string") return h("div", { class: "value-editor stack" },
        h(Textarea, {
          rows: 2, value: value as string, "aria-label": props.label, spellcheck: "false",
          onInput: (e: Event) => { props.write((e.target as HTMLTextAreaElement).value); touch(); },
        }));
      if (kind === "number") return h("div", { class: "value-editor stack" },
        h(Input, {
          type: "number", step: "any", value: value as number, "aria-label": props.label, spellcheck: "false",
          onInput: (e: Event) => {
            const raw = (e.target as HTMLInputElement).value;
            if (!raw.trim() || !Number.isFinite(Number(raw))) return;
            props.write(Number(raw)); touch();
          },
        }));
      return null;
    };
  },
});

/** 立即签到按钮与结果输出。 */
export const CheckinAction = defineComponent({
  name: "CheckinAction",
  props: {
    providerId: { type: String, required: true },
    config: { type: Object as PropType<PageObject | undefined>, default: undefined },
    index: { type: Number, required: true },
  },
  setup(props) {
    const running = ref(false);
    const result = ref<{ text: string; failed: boolean } | null>(null);
    const identity = () => JSON.stringify([props.providerId, L.checkinAccount(props.config!, props.index).keyId]);
    const dirty = () => dirtyNow();
    function disabled(): boolean {
      if (!props.config) return true;
      if (!chrome.revision || !token() || chrome.saving || running.value || dirty()) return true;
      return !L.checkinAccount(props.config, props.index).eligible;
    }
    async function run(): Promise<void> {
      if (running.value || disabled()) return;
      const fly = identity();
      running.value = true;
      result.value = null;
      const { keyId } = L.checkinAccount(props.config!, props.index);
      try {
        const response = await pageFetch("api/checkin/run", { revision: chrome.revision, providerId: props.providerId, keyId });
        const body: unknown = await response.json();
        if (!response.ok) throw new Error(isObj(body) && typeof body.error === "string" ? body.error : "签到失败，请重试");
        if (!isObj(body) || !["claimed", "done", "ineligible", "inactive", "captcha", "failed"].includes(String(body.outcome))) throw new Error("签到结果无效");
        void fly;
        const parts = [`结果：${String(body.outcome)}`];
        if (typeof body.message === "string") parts.push(body.message);
        if (typeof body.credit === "number") parts.push(`额度：${body.credit}`);
        if (typeof body.streak === "number") parts.push(`连续签到：${body.streak}`);
        if (typeof body.until === "string") parts.push(`有效期：${body.until}`);
        result.value = { text: parts.join("；"), failed: body.outcome === "failed" };
      } catch (error) {
        result.value = { text: `签到失败：${error instanceof Error ? error.message : "无法连接签到服务，请重试"}`, failed: true };
      } finally {
        running.value = false;
        touch();
      }
    }
    return () => {
      if (!props.config) return null;
      const eligible = L.checkinAccount(props.config, props.index).eligible;
      const title = dirty() ? "请先保存配置" : !eligible ? "需要启用供应商、有效签到方式和账号或池外层的 cred" : "";
      return h("div", { class: "stack" },
        h("div", { class: "model-toolbar" },
          h(Button, { variant: "outline", size: "sm", "aria-label": `账号 ${props.index + 1} 立即签到`, disabled: disabled(), title, onClick: () => void run() }, running.value ? "正在签到…" : "立即签到")),
        h("p", { class: cn("hint", result.value?.failed && "error-text"), "aria-live": "polite" }, running.value ? "正在签到…" : result.value?.text ?? ""));
    };
  },
});

/** API key / 账号池字段。 */
export const KeyConfigField = defineComponent({
  name: "KeyConfigField",
  props: { ctx: { type: Object as PropType<FormCtx>, required: true } },
  setup(props) {
    return () => {
      const ctx = props.ctx;
      const layer = ctx.layer;
      const inherited = ctx.inherited;
      const read = () => layer.key ?? layer.apiKey;
      const inheritedKey = inherited.key ?? inherited.apiKey;
      const write = (value: unknown) => { ctx.set(["key"], value); ctx.set(["apiKey"], undefined); };
      const entries = () => L.asList<string | PageObject>(read());
      const effective = ctx.kind === "provider" ? L.mergedFor(state.options, layer) : undefined;
      const update = (index: number, value: string | PageObject) => {
        const next = entries().slice();
        next[index] = value;
        write(Array.isArray(read()) || next.length !== 1 ? next : next[0]);
        touch();
      };
      const style = L.balanceChoice(layer.balance ?? inherited.balance ?? true) ?? "none";
      const checkin = L.mergedCheckin(inherited.checkin, layer.checkin === undefined ? undefined : layer.checkin);
      const preset = checkin?.type === "preset" ? L.PRESETS.get(checkin.preset) : undefined;
      const poolOnly = preset?.credential.scope === "account";
      const spec = credSpec(checkin, preset);
      const custom = customOrLegacy(checkin);
      const registry = state.options.telegramAccounts;
      const memberSpec = custom ? { ...spec, hint: "池成员的 cred 单独保留，自定义签到使用池外层的 cred。" } : spec;
      const telegramIds = (custom || preset?.telegram) && registry && !globalThis.AutocompactTelegramConfig.problem(registry)
        ? (registry as { accounts: string[] }).accounts : undefined;
      const summary = h("div", { class: "binding-summary" },
        h("p", { class: "hint" }, h("strong", {}, "签到："), credSummary(spec)),
        h("p", { class: "hint" }, h("strong", {}, "余额："), `${L.BALANCE_SPECS[style].name}，${L.BALANCE_SPECS[style].summary}`));
      const protocolNames = { responses: "Responses", anthropic: "Messages", chat: "Chat Completions" };
      const selectedProtocols = (entry: unknown) => L.accountProtocols(entry, layer.protocol ?? inherited.protocol);
      const bindingValue = (entry: string | PageObject, key: "cred" | "balance_key") => (typeof entry === "string" ? undefined : (entry as PageObject)?.[key]);
      return h("div", { class: "stack key-config" },
        summary,
        read() === undefined ? h("p", { class: "hint" }, inheritedKey === undefined ? "尚未配置 API key。" : "正在继承 API key；添加或编辑前可复制继承配置。") : null,
        read() === undefined && ctx.kind === "provider" ? L.asList<string | PageObject>(inheritedKey).map((entry, index) => h("div", { class: "model account inherited-account" },
          h("strong", {}, `${isObj(entry) ? entry.name ?? entry.id ?? `账号 ${index + 1}` : `账号 ${index + 1}`}${isObj(entry) && Object.hasOwn(entry, "keys") ? " · 密钥池" : ""}（继承）`),
          h("p", { class: "hint" }, "只读继承账号，上游协议 " + selectedProtocols(entry).map((p) => protocolNames[p]).join("、") + "。复制继承配置后可编辑。"),
          h(CheckinAction, { providerId: ctx.name ?? "", config: effective, index }))) : null,
        ...entries().map((entry, index) => {
          const get = () => entries()[index];
          const pool = isObj(entry) && Object.hasOwn(entry, "keys");
          const telegramAccount = isObj(entry) ? entry.telegramAccount : undefined;
          const set = (key: string, value: unknown) => {
            const current = get();
            const next: PageObject = isObj(current) ? { ...current } : { key: current };
            if (value === undefined) delete next[key]; else next[key] = value;
            update(index, next);
          };
          const label = `账号 ${index + 1}`;
          const metadata = (key: "id" | "name", text: string) => h("label", { class: "inline" }, text,
            h(Input, { type: "text", value: typeof entry === "string" ? "" : entry?.[key] ?? "", "aria-label": `${label} ${key}`, spellcheck: "false", onInput: (e: Event) => { set(key, (e.target as HTMLInputElement).value || undefined); touch(); } }));
          const protocols = selectedProtocols(entry);
          const toggleProtocol = (protocol: PageProtocol, checked: boolean) => {
            const next = L.PROTOCOLS.filter((p) => p === protocol ? checked : protocols.includes(p));
            if (!next.length) return;
            const current = get();
            const account: PageObject = isObj(current) ? { ...current } : { key: current };
            if (typeof current === "string" && effective?.cred !== undefined) account.cred = effective.cred;
            delete account.protocol;
            account.protocols = next;
            update(index, account);
            refreshMain();
          };
          const poolKeys = (): (string | PageObject)[] => (get() as PageObject).keys;
          return h("div", { class: "model account key-account" },
            h("div", { class: "key-account-head" }, h("strong", {}, pool ? `${label} · 密钥池` : label),
              h(Button, { variant: "ghost", size: "icon-sm", class: "ghost-icon", "aria-label": `移除 ${label}`, title: "移除账号", onClick: () => { const next = entries().filter((_, i) => i !== index); write(next.length ? next : undefined); refreshMain(); touch(); } }, h(Icon, { name: "trash" }))),
            h("div", { class: "model-grid" }, metadata("id", "账号 ID（可选）"), metadata("name", "显示名称（可选）")),
            h("div", { class: "stack" },
              h("span", { class: "inline-title" }, "上游协议"),
              h("div", { class: "row" }, L.PROTOCOLS.map((protocol) => h("label", { class: "check" },
                h("input", { type: "checkbox", "aria-label": `${label} ${protocolNames[protocol]}`,
                  checked: protocols.includes(protocol), disabled: protocols.length === 1 && protocols[0] === protocol,
                  onChange: (e: Event) => toggleProtocol(protocol, (e.target as HTMLInputElement).checked) }), protocolNames[protocol]))),
              h("p", { class: "hint" }, "优先使用客户端协议，否则依次选择 Responses、Messages、Chat Completions。" + (pool ? "池内所有密钥共用此设置。" : ""))),
            pool ? h("div", { class: "stack" }, ...(poolKeys() ?? []).map((binding, keyIndex) => {
              const keyLabel = `${label} 池密钥 ${keyIndex + 1}`;
              const current = () => poolKeys()[keyIndex];
              const put = (key: string, value: string | undefined) => {
                const item = current();
                const next: PageObject = isObj(item) ? { ...item } : { key: item };
                if (value === undefined) delete next[key]; else next[key] = value;
                set("keys", poolKeys().map((it, i) => i === keyIndex ? next : it));
                touch();
              };
              return h("div", { class: "key-pool" },
                h(SecretInput, { label: keyLabel, modelValue: isObj(binding) ? binding.key : String(binding ?? ""), onInput: (value: string) => {
                  if (isObj(current())) put("key", value);
                  else { set("keys", poolKeys().map((it, i) => i === keyIndex ? value : it)); touch(); }
                } }),
                !poolOnly ? h(CredentialBinding, { get: () => bindingValue(current() as string | PageObject, "cred") as string | undefined, set: (value?: string) => put("cred", value), label: `${keyLabel} cred`, spec: memberSpec }) : null,
                h(BalanceBinding, { read: () => bindingValue(current() as string | PageObject, "balance_key"), write: (value?: string) => put("balance_key", value), label: `${keyLabel} balance_key`, style }),
                h(Button, { variant: "link", size: "xs", class: "binding-clear", onClick: () => { set("keys", poolKeys().filter((_, i) => i !== keyIndex)); refreshMain(); touch(); } }, `移除 ${keyLabel}`));
            }), h(Button, { variant: "ghost", size: "sm", class: "add-button", onClick: () => { set("keys", [...poolKeys(), ""]); refreshMain(); touch(); } }, `添加 ${label} 池密钥`)) : h(SecretInput, { label: `${label} API key`, modelValue: isObj(entry) ? entry.key : entry, onInput: (value: string) => { if (isObj(get())) set("key", value); else update(index, value); } }),
            preset?.telegram ? h("label", { class: "inline" }, "Telegram 账号", h(NativeSelect, { "aria-label": `${label} Telegram 账号`, value: telegramAccount ?? "",
              onChange: (e: Event) => { set("telegramAccount", (e.target as HTMLSelectElement).value || undefined); touch(); } },
              h("option", { value: "" }, telegramIds?.length ? "请选择账号" : "请先配置全局 Telegram 账号"),
              telegramAccount && !telegramIds?.includes(telegramAccount) ? h("option", { value: telegramAccount }, `${telegramAccount}（未配置）`) : null,
              telegramIds?.map((id) => h("option", { value: id }, id)))) : null,
            h(CredentialBinding, { get: () => bindingValue(get() as string | PageObject, "cred") as string | undefined, set: (value?: string) => set("cred", value), label: `${label} cred`, spec, telegramIds: custom ? telegramIds : undefined }),
            pool ? null : h(BalanceBinding, { read: () => bindingValue(get() as string | PageObject, "balance_key"), write: (value?: string) => set("balance_key", value), label: `${label} balance_key`, style }),
            h(CheckinAction, { providerId: ctx.name ?? "", config: effective, index }));
        }),
        h("div", { class: "model-toolbar" },
          inheritedKey !== undefined && read() === undefined ? h(Button, { variant: "outline", size: "sm", onClick: () => { write(L.clone(inheritedKey)); refreshMain(); touch(); } }, "复制继承的账号配置") : null,
          h(Button, { variant: "ghost", size: "sm", class: "add-button", onClick: () => { write([...entries(), ""]); refreshMain(); touch(); } }, "添加 API key 账号"),
          h(Button, { variant: "ghost", size: "sm", class: "add-button", onClick: () => { write([...entries(), { keys: [""] }]); refreshMain(); touch(); } }, "添加账号池")));
    };
  },
});
