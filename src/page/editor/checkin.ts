// 供应商签到字段：签到方式（继承/关闭/预设/自定义）、预设选择、自定义代码与上传、超时等。
import { defineComponent, ref, type PropType, type VNode } from "vue";
import { h } from "./vnode.ts";
import { touch, refreshMain, isObj, showStatus, generateWafUserAgent } from "./runtime.ts";
import { FieldFrame, KvList } from "./fields.ts";
import { CodeEditor } from "./json.ts";
import type { FormCtx } from "./form.ts";
import type { SectionField } from "./sections.ts";
import { Button } from "./components/ui/button.ts";
import { Input } from "./components/ui/input.ts";
import { NativeSelect } from "./components/ui/native-select.ts";

const L = globalThis.AutocompactLogic;

const customOrLegacy = (value: PageObject | undefined) => value?.type === "code" || value?.type === "upload" || value?.type === "module";
const presetTitle = (preset: PagePreset) => `${preset.name}（${preset.description}）`;

function modeOf(own: unknown, effective: PageObject | undefined): string {
  return own === undefined ? "" : own === false ? "disabled" : customOrLegacy(effective) ? "custom" : isObj(effective) ? String(effective.type) : "invalid";
}

function modeLabel(value: PageObject | false | undefined): string {
  return value === undefined || value === false ? "关闭" : value?.type === "preset" ? "预设" : customOrLegacy(value) ? "自定义" : "无效配置";
}

export const CheckinField = defineComponent({
  name: "CheckinField",
  props: {
    ctx: { type: Object as PropType<FormCtx>, required: true },
    def: { type: Object as PropType<SectionField>, required: true },
    error: { type: String, default: "" },
  },
  setup(props) {
    const stashMode = ref<string>("");
    const uploadRequest = ref(0);
    const generatingUserAgent = ref(false);

    const merged = (ctx: FormCtx) => L.mergeConfig({ checkin: L.clone(ctx.inherited.checkin) }, ctx.layer.checkin === undefined ? {} : { checkin: ctx.layer.checkin }).checkin;

    function switchMode(ctx: FormCtx, next: string): void {
      const bucket = stashMode.value;
      const current = merged(ctx);
      const previous = isObj(current) ? current : ctx.inherited.checkin;
      const restore = isObj(current) ? L.clone(current) : undefined;
      if (next === "custom" && (bucket === "module" || (isObj(previous) && customOrLegacy(previous)))) {
        const code = restore?.type === "upload" || restore?.type === "module" ? "code" : "custom";
        ctx.set(["checkin"], L.checkinForMode(previous, code));
      } else {
        ctx.set(["checkin"], L.checkinForMode(previous, next === "custom" ? (bucket === "module" ? "code" : bucket || "custom") : next));
      }
      void restore;
      refreshMain(); touch();
    }

    return () => {
      const ctx = props.ctx;
      const def = props.def;
      const own = ctx.layer.checkin;
      const inherited = ctx.inherited.checkin;
      const effective = merged(ctx);
      const mode = modeOf(own, effective);
      const active = isObj(effective);
      const preset = effective?.type === "preset";
      const custom = customOrLegacy(effective);
      const code = effective?.type === "code";
      const legacy = effective?.type === "module";
      const selectedPreset = preset ? L.PRESETS.get(effective.preset as string) : undefined;
      const picker = h(NativeSelect, { "aria-label": "签到方式", value: mode, onChange: (e: Event) => switchMode(ctx, (e.target as HTMLSelectElement).value) },
        h("option", { value: "" }, ctx.kind !== "defaultTemplate" ? `继承（${modeLabel(inherited)}）` : `默认（${modeLabel(inherited)}）`),
        h("option", { value: "disabled" }, "关闭"),
        h("option", { value: "preset", disabled: !L.PRESETS.size }, L.PRESETS.size ? "预设" : "预设（暂无可用预设）"),
        h("option", { value: "custom" }, "自定义"),
        !["", "disabled", "preset", "custom"].includes(mode) ? h("option", { value: mode ?? "invalid" }, "无效配置，请选择方式") : null);

      const sourceDef: SectionField = { type: "text", path: ["checkin", "source"], label: code ? "异步函数体（source）" : "模块代码（source）", wide: true,
        hint: code ? "只填写 async function(ctx) 的函数体，不要填写 export 或完整函数。"
          : "填写或上传 JS / MJS 模块，需 export default async function(ctx)。" };
      const sourceEditor = custom && !legacy ? h(CodeEditor, {
        value: String(effective.source ?? ""), label: sourceDef.label,
        placeholder: code ? "const response = await ctx.fetch(\"checkin\", { method: \"POST\", headers: ctx.headers });\nreturn { outcome: response.ok ? \"done\" : \"failed\" };" : "export default async function(ctx) {\n  return { outcome: \"done\" };\n}",
        onChange: (value: string) => { uploadRequest.value++; ctx.set(["checkin", "source"], value); touch(); },
      }) : null;
      const fileInput = custom ? h(Input, { type: "file", accept: ".js,.mjs,text/javascript,application/javascript", "aria-label": "上传签到文件",
        onChange: async (e: Event) => {
          const file = (e.target as HTMLInputElement).files?.[0];
          const request = ++uploadRequest.value;
          if (!file) return;
          try {
            if (!/\.(?:m?js)$/i.test(file.name)) throw new Error("请选择 .js 或 .mjs 文件");
            const text = (await file.text()).replace(/^\uFEFF/, "");
            if (uploadRequest.value !== request) return;
            if (!text.trim()) throw new Error("文件内容为空，请选择包含签到模块代码的文件");
            const current = merged(ctx);
            ctx.set(["checkin"], { ...L.checkinForMode(current, "upload"), source: text });
            refreshMain(); touch(); showStatus("已载入文件，请检查代码后保存配置。");
          } catch (error) {
            if (request === uploadRequest.value) {
              const { message } = error as Error;
              showStatus(message === "请选择 .js 或 .mjs 文件" || message?.startsWith("文件内容为空") ? message : "读取文件失败，请重新选择文件。", "error");
            }
          } finally { (e.target as HTMLInputElement).value = ""; }
        } }) : null;

      const parts: VNode[] = [
        FieldFrame({
          label: def.label, wide: true, hint: def.hint, own: own !== undefined,
          reset: own !== undefined ? () => { ctx.set(["checkin"], undefined); refreshMain(); touch(); } : undefined,
        }, [picker]),
      ];
      if (preset) {
        parts.push(FieldFrame({ label: "签到预设", wide: true, hint: selectedPreset?.ui.hint }, [
          h(NativeSelect, { "aria-label": "签到预设", value: selectedPreset ? selectedPreset.id : String(effective.preset ?? ""), onChange: (e: Event) => { ctx.set(["checkin", "preset"], (e.target as HTMLSelectElement).value); refreshMain(); touch(); } },
            Array.from(L.PRESETS.values(), (entry) => h("option", { value: entry.id }, presetTitle(entry))),
            !selectedPreset ? h("option", { value: String(effective.preset ?? "") }, "请选择有效预设") : null),
        ]));
        if (selectedPreset?.id === "12zx") {
          parts.push(FieldFrame({ label: "维持余额（$）", wide: true, hint: "签到后按当前账号的余额查询配置读取余额，低于目标时按差额兑换；达到目标时跳过兑换。请选择 NewAPI 余额预设并填写公益站系统访问令牌。配置 balance_key 后每次执行自动续期公益余额 24 小时。留空继承或兑换全部可用算力，0 表示仅补足负余额。",
            own: isObj(own) && Object.hasOwn(own, "targetBalance"),
            reset: () => { ctx.set(["checkin", "targetBalance"], undefined); refreshMain(); touch(); } }, [
            h(Input, { type: "number", "aria-label": "维持余额（$）", min: 0, step: "any", value: effective.targetBalance ?? "", placeholder: "留空兑换全部可用算力",
              onInput: (e: Event) => { const raw = (e.target as HTMLInputElement).value; ctx.set(["checkin", "targetBalance"], raw.trim() === "" ? undefined : Number(raw)); touch(); } }),
          ]));
        }
      }
      if (custom) {
        parts.push(FieldFrame({ label: "自定义方式", wide: true, hint: "函数体与模块共用 source，切换后请检查代码格式。" }, [
          h(NativeSelect, { "aria-label": "自定义方式", value: legacy ? "legacy" : code ? "code" : "upload", onChange: (e: Event) => switchMode(ctx, (e.target as HTMLSelectElement).value) },
            h("option", { value: "code" }, "异步函数体"),
            h("option", { value: "upload" }, "模块代码（支持上传）"),
            legacy ? h("option", { value: "legacy", disabled: true }, "旧配置（请上传文件替换）") : null),
        ]));
        parts.push(h("div", { class: "stack upload-block" },
          h("label", { class: "inline" }, "上传签到文件", fileInput),
          h("p", { class: "hint" }, "选择 .js / .mjs 文件会替换 source 并切换为模块代码。"),
          legacy ? h("p", { class: "hint warn" }, "当前配置仍引用旧本地模块，请上传文件替换或切换到代码方式。") : null));
        parts.push(h("p", { class: "hint warn" }, "签到代码以服务权限执行，不是沙箱；请仅运行你信任的代码。"));
        parts.push(h("p", { class: "hint" }, "外层 cred 填全局 Telegram 账号 ID 后，脚本可通过 ctx.telegram 操作该账号。"));
      }
      if (active) {
        parts.push(h("p", { class: "hint" }, "独立服务按 Cron 自动签到，账号或池外层填写非空 cred 即参与签到，也可在账号卡片立即签到。"));
        if (!preset) {
          parts.push(FieldFrame({ label: "刷新令牌（refreshToken）", wide: true, hint: "可选，脚本通过 ctx.refreshToken 读取；清空会覆盖继承，重置可恢复。",
            own: own !== undefined && isObj(own) && Object.hasOwn(own, "refreshToken"),
            reset: () => { ctx.set(["checkin", "refreshToken"], undefined); refreshMain(); touch(); } }, [
            h(Input, { type: "password", "aria-label": "刷新令牌（refreshToken）", autocomplete: "off", spellcheck: "false", value: effective.refreshToken ?? "", placeholder: "可选网页刷新令牌",
              onInput: (e: Event) => { ctx.set(["checkin", "refreshToken"], (e.target as HTMLInputElement).value); touch(); } }),
          ]));
        }
        const effectiveHeaders = isObj(effective.headers) ? effective.headers : {};
        const headerEntries = Object.entries(effectiveHeaders) as [string, unknown][];
        const writeHeaders = (entries: [string, unknown][]) => {
          ctx.set(["checkin", "headers"], entries.length ? Object.fromEntries(entries) : undefined);
        };
        const generateUserAgent = async () => {
          if (generatingUserAgent.value) return;
          generatingUserAgent.value = true;
          try {
            const userAgent = await generateWafUserAgent();
            const current = merged(ctx);
            const currentHeaders = isObj(current) && isObj(current.headers) ? current.headers : {};
            const inheritedName = Object.keys(currentHeaders).find((name) => name.trim().toLowerCase() === "user-agent");
            const ownCheckin = isObj(ctx.layer.checkin) ? ctx.layer.checkin : undefined;
            const ownHeaders = ownCheckin && isObj(ownCheckin.headers) ? ownCheckin.headers : {};
            const next = Object.entries(ownHeaders).map(([name, value]) => [name, value] as [string, unknown]);
            const existing = next.find(([name]) => name.trim().toLowerCase() === "user-agent");
            if (existing) existing[1] = userAgent;
            else next.push([inheritedName ?? "User-Agent", userAgent]);
            ctx.set(["checkin", "headers"], Object.fromEntries(next));
            touch();
          } catch (error) {
            showStatus(`生成 UA 失败：${(error as Error).message ?? error}`, "error");
          } finally {
            generatingUserAgent.value = false;
          }
        };
        parts.push(FieldFrame({
          label: "签到请求头", wide: true, hint: "签到默认经过 wafer-ts，忽略此处配置和固定请求头。",
          own: own !== undefined && isObj(own) && Object.hasOwn(own, "headers"),
          reset: () => { ctx.set(["checkin", "headers"], undefined); refreshMain(); },
          actions: h(Button, { variant: "outline", size: "xs", disabled: generatingUserAgent.value, onClick: () => { void generateUserAgent(); } }, "生成 UA"),
        }, [h(KvList, { entries: headerEntries, addLabel: "添加请求头", onChange: writeHeaders })]));
      }
      if (sourceEditor) parts.push(FieldFrame({ label: sourceDef.label, wide: true, hint: sourceDef.hint, own: own !== undefined && isObj(own) && Object.hasOwn(own, "source"),
        reset: () => { ctx.set(["checkin", "source"], undefined); refreshMain(); touch(); } }, [sourceEditor]));
      if (active) {
        const timeout = isObj(own) && own.timeoutMs !== undefined ? String(own.timeoutMs) : "";
        parts.push(FieldFrame({ label: "签到超时（ms）", hint: "至少 100，默认 30000；留空继承或使用默认值。", own: timeout !== "",
          reset: () => { ctx.set(["checkin", "timeoutMs"], undefined); refreshMain(); touch(); } }, [
          h(Input, { type: "number", value: timeout, placeholder: "继承或默认 30000", min: 100, step: 1, onInput: (e: Event) => { const raw = (e.target as HTMLInputElement).value; ctx.set(["checkin", "timeoutMs"], raw.trim() === "" ? undefined : Number(raw)); touch(); } }),
        ]));
      }
      if (custom) {
        parts.push(h("details", { class: "ctx-details" }, h("summary", {}, "ctx 与返回结果约定"), h("div", { class: "stack" },
          h("p", { class: "hint" }, "ctx 包含 id、baseURL、baseURLs、protocol、key、keys、credential、refreshToken、headers（Headers）、provider（宿主描述）、signal 和 fetch。ctx.credential 是当前 API key 对象的 cred，ctx.refreshToken 来自可选 checkin.refreshToken；未配置时为空字符串，不会自动用作请求认证，自定义签到不会自动刷新。"),
          h("p", { class: "hint" }, "ctx.fetch 将相对路径解析到首个 API 根地址，沿用超时、http1Only 和 TLS 设置，redirect 为 error。它不会自动添加认证；如需认证，请显式传入 headers: ctx.headers。ctx.queryBalance() 按当前账号的余额查询配置读取完整余额，沿用 balance_key、自定义脚本和余额网络设置；查询关闭、缺少凭据或任一凭据失败时抛出错误。"),
          h("p", { class: "hint" }, "只有 cred 去除首尾空白后精确匹配全局 ID 才有 ctx.telegram，ctx.credential 仍为原文。sendMessage(peer, text) 发送纯文本；getMessages(peer, limit) 从新到旧读取 1–100 条消息，默认 10 条。"),
          h("p", { class: "hint" }, "waitForReply(peer, afterId) 等待该对话中 ID 更大的第一条非本人消息；clickButton(peer, messageId, text) 仅点击文字完全匹配且唯一的回调按钮，返回应答文字。"),
          h("p", { class: "hint" }, "返回 { outcome: \"done\" } 等结果。Magpie outcome：claimed、done、ineligible、inactive、captcha、failed。错误默认返回安全提示，不回显凭据。"))));
      }
      return h("div", { class: "field wide stack checkin-field" },
        ...parts,
        props.error ? h("p", { class: "error-text", role: "alert" }, props.error) : null);
    };
  },
});
