import { defineComponent, type PropType } from "vue";
import { h } from "./vnode.ts";
import { isObj, refreshMain, showStatus, touch } from "./runtime.ts";
import type { FormCtx } from "./form.ts";
import { NativeSelect } from "./components/ui/native-select.ts";
import { Input } from "./components/ui/input.ts";
import { CodeEditor } from "./json.ts";

const L = globalThis.AutocompactLogic;
const presets = L.BALANCE_IDS;

export const BalanceField = defineComponent({
  props: {
    ctx: { type: Object as PropType<FormCtx>, required: true },
    label: { type: String, required: true },
  },
  setup(props) {
    let upload = 0;
    const commit = (value: unknown) => {
      upload++;
      props.ctx.set(["balance"], value);
      refreshMain();
      touch();
    };
    return () => {
      const { ctx } = props;
      const value = ctx.layer.balance;
      const inherited = L.balanceChoice(ctx.inherited.balance ?? true);
      const defaultId = L.balanceChoice(true);
      const selected = presets.includes(inherited) ? inherited : defaultId === "none" ? presets[0] : defaultId;
      const display = inherited ? L.BALANCE_SPECS[inherited].name : "无效配置";
      const style = L.balanceChoice(value);
      const mode = value === undefined ? "" : !style ? "__invalid_balance__" : style === "none" || style === "custom" ? style : "preset";
      const select = h(NativeSelect, { "aria-label": props.label, value: mode, onChange: (event: Event) => {
        const next = (event.target as HTMLSelectElement).value;
        if (next === "preset") commit({ type: "preset", preset: selected });
        else if (next === "custom") commit(inherited === "custom" ? { ...ctx.inherited.balance } : { type: "code", source: "" });
        else if (next === "none" || next === "") commit(next === "none" ? false : undefined);
      } },
        h("option", { value: "" }, (ctx.kind === "defaultTemplate" ? "默认" : "继承") + "（" + display + "）"),
        h("option", { value: "none" }, "不获取"), presets.length > 0 && h("option", { value: "preset" }, "预设"), h("option", { value: "custom" }, "自定义"),
        mode === "__invalid_balance__" ? h("option", { value: mode }, "无效配置（" + String(value) + "）") : null);
      if (mode === "preset") return h("div", { class: "stack" }, select,
        h(NativeSelect, { "aria-label": "余额预设", value: style, onChange: (event: Event) =>
          commit({ type: "preset", preset: (event.target as HTMLSelectElement).value }) },
          presets.map(id => h("option", { value: id }, L.BALANCE_SPECS[id].name))));
      if (mode !== "custom" || !isObj(value)) return select;
      const source = typeof value.source === "string" ? value.source : "";
      const edit = (text: string) => { upload++; ctx.set(["balance", "source"], text); touch(); };
      return h("div", { class: "stack upload-block" }, select,
        h(NativeSelect, { "aria-label": "余额自定义方式", value: value.type, onChange: (event: Event) => {
          const type = (event.target as HTMLSelectElement).value;
          commit({ type, source: type === "module" || value.type === "module" ? "" : source });
        } }, h("option", { value: "code" }, "函数体"), h("option", { value: "upload" }, "模块代码（支持上传）"),
          h("option", { value: "module" }, "本地模块路径")),
        value.type === "module" ? h(Input, { "aria-label": "余额模块路径", value: source, placeholder: "./balance.mjs",
          onInput: (event: Event) => edit((event.target as HTMLInputElement).value) }) : h(CodeEditor, {
          label: "余额查询代码", value: source, onChange: edit,
          placeholder: value.type === "code" ? 'return (await (await ctx.fetch("usage")).json()).remaining;' : 'export default async function(ctx) {\n  return (await (await ctx.fetch("usage")).json()).remaining;\n}',
        }),
        h(Input, { type: "file", accept: ".js,.mjs", "aria-label": "上传余额查询文件", onChange: async (event: Event) => {
          const input = event.target as HTMLInputElement;
          const file = input.files?.[0];
          if (!file) return;
          const request = ++upload;
          try {
            const source = (await file.text()).replace(/^\uFEFF/, "");
            if (request !== upload || ctx.layer.balance !== value || props.ctx.layer !== ctx.layer) return;
            if (!/\.m?js$/i.test(file.name) || !source.trim()) throw new Error();
            commit({ type: "upload", source });
          } catch { showStatus("请选择非空的 JS 或 MJS 模块文件", "error"); }
          finally { input.value = ""; }
        } }),
        h("p", { class: "hint" }, "脚本以服务权限执行。ctx.fetch 默认使用 balance_key 进行 Bearer 认证。返回有限数值，模块需默认导出 async function(ctx)。"));
    };
  },
});
