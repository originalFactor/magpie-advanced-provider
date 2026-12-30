import { migrateOptions } from "../../lib/config-migration.ts";
// 签到代码编辑器；配置导入/导出页面。
import { defineComponent, onBeforeUnmount, ref, watch, type PropType } from "vue";
import { h } from "./vnode.ts";
import { chrome, state, showStatus, refreshMain, dirtyNow, exportJson } from "./runtime.ts";
import { PageHead } from "./components/page-shell.ts";
import { Button } from "./components/ui/button.ts";
import { Input } from "./components/ui/input.ts";
import Icon from "./icons.ts";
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

const transferLimit = 16 * 1024 * 1024;

export default defineComponent({
  name: "TransferPage",
  setup() {
    const fileInput = ref<HTMLInputElement | null>(null);
    const outputArea = ref<HTMLTextAreaElement | null>(null);
    const password = ref("");
    const source = ref("");
    const output = ref("");
    const busy = ref(false);
    let closed = false;
    onBeforeUnmount(() => { closed = true; });
    watch(() => chrome.revision, () => { output.value = ""; });

    function chooseFile() {
      try { fileInput.value?.click(); }
      catch { showStatus("当前环境无法选择文件，请直接粘贴 JSON。", "error"); }
    }

    async function loadFile(event: Event) {
      const control = event.target as HTMLInputElement;
      const file = control.files?.[0];
      if (!file) return;
      busy.value = true;
      try {
        if (file.size > transferLimit) throw new Error("文件超过 16 MiB 限制");
        source.value = await file.text();
        if (!closed) showStatus("文件已读入，请检查内容后载入草稿。", "ok");
      } catch (error) {
        if (!closed) showStatus(`读取失败：${(error as Error).message}。也可直接粘贴 JSON。`, "error");
      } finally { control.value = ""; busy.value = false; }
    }

    async function stage() {
      busy.value = true;
      try {
        if (new TextEncoder().encode(source.value).length > transferLimit) throw new Error("内容超过 16 MiB 限制");
        const parsed: unknown = JSON.parse(await decryptTransfer(source.value, password.value));
        if (closed) return;
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("最外层必须是 JSON 对象");
        state.options = migrateOptions(parsed as PageObject);
        output.value = "";
        refreshMain();
        showStatus("已替换当前草稿，点击「保存」后生效。", "ok");
      } catch (error) {
        if (!closed) showStatus(`导入失败：${(error as Error).message}`, "error");
      } finally { busy.value = false; }
    }

    async function generate() {
      busy.value = true;
      output.value = "";
      const revision = chrome.revision;
      try {
        const result = await exportJson();
        const plain = JSON.stringify(result.options, null, 2) + "\n";
        const text = password.value ? await encryptTransfer(plain, password.value) : plain;
        if (closed || revision !== chrome.revision || dirtyNow()) return;
        output.value = text;
        showStatus(result.warnings.length ? result.warnings.join("；") : "已生成 JSON，可复制或下载。", result.warnings.length ? "error" : "ok");
      } catch (error) {
        if (!closed) showStatus(`导出失败：${(error as Error).message}`, "error");
      } finally { busy.value = false; }
    }

    async function copy() {
      const text = output.value;
      try {
        await window.navigator.clipboard.writeText(text);
        if (!closed) showStatus("已复制到剪贴板。", "ok");
      } catch {
        if (closed || output.value !== text) return;
        outputArea.value?.focus();
        outputArea.value?.select();
        showStatus("已选中输出内容，请按 Ctrl+C、⌘C 或长按复制。");
      }
    }

    function download() {
      try {
        const url = URL.createObjectURL(new Blob([output.value], { type: "application/json" }));
        try {
          const anchor = document.createElement("a");
          anchor.href = url;
          anchor.download = "magpie-autocompact-options.json";
          anchor.click();
          showStatus("若下载未开始，请复制输出框中的 JSON。");
        } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
      } catch { showStatus("当前环境无法下载，请复制输出框中的 JSON。", "error"); }
    }

    const area = { class: "mono", spellcheck: false, autocapitalize: "off", autocomplete: "off", translate: "no" };
    return () => {
      const disabled = busy.value || chrome.saving;
      const dirty = dirtyNow();
      return h("div", { class: "transfer" },
        h(PageHead, { title: "导入/导出", intro: "直接粘贴或复制 JSON 即可迁移配置。也可以选择本地文件或下载备份。" }),
        h("section", { class: "transfer-workspace" },
          h("div", { class: "transfer-security" },
            h("div", null,
              h("h3", null, h(Icon, { name: "shield" }), "备份密码", h("span", { class: "hint" }, "可选")),
              h("p", { class: "hint" }, "配置含密钥和 Telegram 登录会话。留空将导出明文，导入加密内容时请填写原密码。")),
            h(Input, { type: "password", autocomplete: "new-password", "aria-label": "AES-256 密码（可选）",
              placeholder: "输入密码启用 AES-256 加密", value: password.value, disabled,
              onInput: (event: Event) => { password.value = (event.target as HTMLInputElement).value; output.value = ""; } })),
          h("div", { class: "transfer-panes" },
            h("section", { class: "transfer-pane" },
              h("div", { class: "transfer-row" },
                h("h3", null, h(Icon, { name: "down" }), "导入配置"),
                h("input", { ref: fileInput, hidden: true, type: "file", accept: ".json,application/json",
                  "aria-label": "导入 JSON 配置文件", onChange: loadFile }),
                h(Button, { variant: "ghost", size: "sm", disabled, onClick: chooseFile },
                  h(Icon, { name: "upload" }), "选择文件")),
              h("textarea", { ...area, "aria-label": "导入 JSON 输入框", value: source.value, readonly: busy.value,
                placeholder: "在此粘贴完整的 JSON 配置或加密备份",
                onInput: (e: Event) => { source.value = (e.target as HTMLTextAreaElement).value; } }),
              h("p", { class: "hint" }, dirty ? "载入将覆盖未保存的修改。保存后生效。" : "最多 16 MiB。载入后请检查草稿并保存。"),
              h("div", { class: "transfer-row" },
                h(Button, { disabled: disabled || !source.value.trim(), onClick: stage }, "载入草稿"),
                h(Button, { variant: "ghost", size: "sm", disabled: disabled || !source.value, onClick: () => { source.value = ""; } }, "清空输入"))),
            h("section", { class: "transfer-pane" },
              h("div", { class: "transfer-row" },
                h("h3", null, h(Icon, { name: "up" }), "导出配置"),
                h(Button, { variant: "ghost", size: "sm", disabled: !output.value, onClick: download },
                  h(Icon, { name: "down" }), "下载文件")),
              h("textarea", { ...area, ref: outputArea, "aria-label": "导出 JSON 输出框", readonly: true, value: output.value,
                placeholder: "点击「生成 JSON」后，在此选中并复制内容" }),
              h("p", { class: "hint", "aria-live": "polite" }, dirty ? "请先保存或撤销修改，再生成 JSON。"
                : (password.value ? "AES-256 加密" : "明文 JSON") + " · 使用最近保存的配置"),
              h("div", { class: "transfer-row" },
                h(Button, { disabled: disabled || !chrome.revision || dirty, onClick: generate }, "生成 JSON"),
                h(Button, { variant: "outline", disabled: !output.value, onClick: copy }, h(Icon, { name: "copy" }), "复制输出"),
                h(Button, { variant: "ghost", size: "sm", disabled: !output.value, onClick: () => { output.value = ""; } }, "清空输出"))))));
    };
  },
});
