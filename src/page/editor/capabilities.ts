import { defineComponent, onMounted, ref } from "vue";
import type { CapabilityRecord, ProviderCapability } from "../../lib/service-contract.ts";
import { h } from "./vnode.ts";
import { connectionError, pageFetch } from "./runtime.ts";
import { Badge } from "./components/ui/badge.ts";
import { Button } from "./components/ui/button.ts";

const labels: Record<ProviderCapability, string> = {
  websocket: "WebSocket", compaction_trigger: "Responses 压缩触发器", "/responses/compact": "Responses 压缩端点",
};

export default defineComponent({
  name: "ProviderCapabilities",
  props: { providerId: { type: String, required: true } },
  setup(props) {
    const records = ref<CapabilityRecord[]>([]);
    const busy = ref(false), loaded = ref(false), error = ref(""), notice = ref("");
    async function request(capabilityId?: string) {
      busy.value = true;
      error.value = notice.value = "";
      try {
        const response = await pageFetch(`api/capabilities/${capabilityId ? "remove" : "get"}`, {
          providerId: props.providerId, ...(capabilityId ? { capabilityId } : {}),
        });
        const reply = await response.json();
        if (!response.ok) throw new Error(reply.error || connectionError);
        records.value = reply.capabilities;
        loaded.value = true;
        if (capabilityId) notice.value = "已移除标记，下次请求将重新探测。";
      } catch (cause) { error.value = cause instanceof Error ? cause.message : connectionError; }
      finally { busy.value = false; }
    }
    onMounted(() => void request());
    return () => h("div", { class: "form-group" },
      h("div", { class: "row" },
        h("h3", { class: "group-title grow" }, "已探测能力"),
        h(Button, { variant: "outline", size: "sm", disabled: busy.value, onClick: () => void request() }, "刷新能力标记")),
      h("p", { class: "card-desc" }, "自动记录 WebSocket 与 Responses 原生压缩的支持情况，后续请求会跳过已标记为不支持的能力。移除标记立即生效，下次请求重新探测。"),
      error.value ? h("p", { class: "error-text", role: "alert" }, error.value) : null,
      notice.value ? h("p", { class: "hint", role: "status" }, notice.value) : null,
      ...records.value.map(record => h("div", { class: "row", key: record.id },
        h("div", { class: "grow" },
          h("strong", {}, labels[record.capability]),
          h("p", { class: "hint" }, record.url),
          record.model ? h("p", { class: "hint" }, "模型：" + record.model) : null),
        h(Badge, { variant: record.supported ? "secondary" : "outline" }, record.supported ? "支持" : "不支持"),
        h(Button, { variant: "ghost", size: "sm", disabled: busy.value, "aria-label": "移除" + labels[record.capability] + "能力标记",
          onClick: () => void request(record.id) }, "移除"))),
      loaded.value && !records.value.length ? h("p", { class: "hint" }, "暂无能力标记，使用相关功能后自动记录。") : null);
  },
});
