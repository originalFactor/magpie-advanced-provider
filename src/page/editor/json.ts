import { migrateOptions } from "../../lib/config-migration.ts";
// 签到代码编辑器；配置导入/导出页面。
import { defineComponent, ref, type PropType } from "vue";
import { h } from "./vnode.ts";
import { chrome, state, showStatus, refreshMain, dirtyNow, exportJson } from "./runtime.ts";
import { PageHead } from "./components/page-shell.ts";
import { Button } from "./components/ui/button.ts";
import { encryptTransfer, decryptTransfer } from "./transfer-crypto.ts";

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };
export function escapeHtml(text: string): string {
  return text.replace(/[&<>]/g, (c) => ESC[c]);
}

// 轻量 JSON 高亮：键、字符串、数字、布尔/null、标点，按词法切分而不解析。
export function highlight(text: string): string {
  const re = /("(?:\\.|[^"\\\n])*"?)(\s*:)?|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false|null)\b|([{}[\],:])/g;
  let out = "", last = 0, m;
  while ((m = re.exec(text))) {
    out += escapeHtml(text.slice(last, m.index));
    const cls = m[1] !== undefined ? (m[2] ? "tk-key" : "tk-str") : m[3] !== undefined ? "tk-num" : m[4] !== undefined ? "tk-lit" : "tk-punc";
    out += `<span class="${cls}">${escapeHtml(m[1] !== undefined ? m[1] : m[0])}</span>` + (m[2] ? `<span class="tk-punc">${escapeHtml(m[2])}</span>` : "");
    last = re.lastIndex;
  }
  return out + escapeHtml(text.slice(last)) + "\n ";
}

// 仅做词法着色，容忍未完成的输入；所有源码先转义，不解析 HTML 或执行 JS。
export function highlightJavascript(text: string): string {
  const re = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*"?|'(?:\\[\s\S]|[^'\\])*'?|`(?:\\[\s\S]|[^`\\])*`?|\b(?:async|await|break|case|catch|class|const|continue|debugger|default|delete|do|else|export|extends|finally|for|from|function|if|import|in|instanceof|let|new|of|return|static|super|switch|this|throw|try|typeof|var|void|while|yield)\b|\b(?:true|false|null|undefined)\b|\b(?:0[xob][\da-f]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?n?)\b|[{}[\]();,.:]/gi;
  let out = "", last = 0;
  for (const match of text.matchAll(re)) {
    const token = match[0];
    const cls = token.startsWith("//") || token.startsWith("/*") ? "tk-comment" : /^["'`]/.test(token) ? "tk-str"
      : /^\d/.test(token) ? "tk-num" : /^(true|false|null|undefined)$/.test(token) ? "tk-lit"
        : /^[\w]+$/.test(token) ? "tk-key" : "tk-punc";
    out += escapeHtml(text.slice(match.index === 0 ? 0 : last)) + `<span class="${cls}">${escapeHtml(token)}</span>`;
    last = match.index! + token.length;
  }
  return out + escapeHtml(text.slice(last)) + "\n ";
}

function scrollSync(pre: HTMLElement | null, area: HTMLTextAreaElement | null): void {
  if (pre && area) { pre.scrollTop = area.scrollTop; pre.scrollLeft = area.scrollLeft; }
}

/** 签到代码编辑器：外层容器 .json-editor，内部 pre + textarea 透明叠加。 */
export const CodeEditor = defineComponent({
  name: "CodeEditor",
  props: {
    value: { type: String, required: true },
    label: { type: String, required: true },
    placeholder: String,
    onChange: { type: Function as PropType<(value: string) => void>, required: true },
  },
  setup(props) {
    const pre = ref<HTMLElement | null>(null);
    const area = ref<HTMLTextAreaElement | null>(null);
    return () => h("div", { class: "json-editor code-editor" },
      h("pre", { class: "mono", "aria-hidden": "true", ref: pre, innerHTML: highlightJavascript(props.value) }),
      h("textarea", {
        class: "mono", spellcheck: "false", wrap: "off", "aria-label": props.label, autocapitalize: "off", autocomplete: "off",
        value: props.value, placeholder: props.placeholder, ref: area,
        onInput: (event: Event) => { const value = (event.target as HTMLTextAreaElement).value; props.onChange(value); scrollSync(pre.value, area.value); },
        onScroll: () => scrollSync(pre.value, area.value),
      }));
  },
});

export default defineComponent({
  name: "TransferPage",
  setup() {
    const input = ref<HTMLInputElement | null>(null);
    const passwordInput = ref<HTMLInputElement | null>(null);
    const password = ref("");
    const currentPassword = () => document.querySelector<HTMLInputElement>('input[aria-label="AES-256 密码（可选）"]')?.value ?? password.value;
    async function importFile(event: Event) {
      const control = event.target as HTMLInputElement;
      const file = control.files?.[0];
      if (!file) return;
      try {
        if (file.size > 16 * 1024 * 1024) throw new Error("文件超过 16 MiB 限制");
        const parsed: unknown = JSON.parse(await decryptTransfer(await file.text(), currentPassword()));
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("最外层必须是 JSON 对象");
        state.options = migrateOptions(parsed as PageObject);
        refreshMain();
        showStatus("配置已载入为未保存草稿。", "ok");
      } catch (error) {
        showStatus(`导入失败：${(error as Error).message}`, "error");
      } finally { control.value = ""; }
    }
    async function download() {
      try {
        const result = await exportJson();
        const plain = JSON.stringify(result.options, null, 2) + "\n";
        const encryptionPassword = currentPassword();
        const text = encryptionPassword ? await encryptTransfer(plain, encryptionPassword) : plain;
        const blob = new Blob([text], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = url; anchor.download = "magpie-autocompact-options.json"; anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 0);
        showStatus(result.warnings.length ? result.warnings.join("；") : "JSON 配置已导出。", result.warnings.length ? "error" : "ok");
      } catch (error) { showStatus(`导出失败：${(error as Error).message}`, "error"); }
    }
    return () => h("div", null,
      h(PageHead, {           title: "导入/导出", intro: "导入会暂存完整严格 JSON 配置，需通过保存提交；导出使用最近一次已保存配置。Telegram 账号 API 凭据会随配置传输。" }),
      h("section", { class: "card" }, h("div", { class: "card-body stack" },
        h("h3", {}, "导入配置"), h("p", { class: "hint" }, "选择 JSON 文件并载入为当前未保存草稿。"),
        h("input", { ref: input, type: "file", accept: ".json,application/json", "aria-label": "导入 JSON 配置文件", onChange: importFile }),
        h("label", { class: "field" }, h("span", { class: "field-label" }, "AES-256 密码（可选）"),
          h("input", { ref: passwordInput, type: "password", value: password.value, autocomplete: "new-password", "aria-label": "AES-256 密码（可选）",
            onInput: (event: Event) => { password.value = (event.target as HTMLInputElement).value; } })))),
      h("section", { class: "card" }, h("div", { class: "card-body stack" },
        h("h3", {}, "导出配置"), h("p", { class: "hint" }, "导出最近保存的配置；存在未保存修改时不可导出。填写 AES-256 密码后，导出的 JSON 会加密。"),
        h(Button, { variant: "outline", disabled: chrome.saving || !chrome.revision || dirtyNow(), onClick: download }, "导出 JSON"))));
  },
});
