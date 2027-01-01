// 请求记录页：展示保留时间内的请求详情，支持结果、供应商、账号与关键字筛选。
import { computed, defineComponent, onMounted, onBeforeUnmount, ref } from "vue";
import { h } from "./vnode.ts";
import { pageFetch, isObj } from "./runtime.ts";
import { PageHead, EmptyState } from "./components/page-shell.ts";
import { Input } from "./components/ui/input.ts";
import { NativeSelect } from "./components/ui/native-select.ts";
import Icon from "./icons.ts";

export default defineComponent({
  name: "RequestsPage",
  setup() {
    const records = ref<PageObject[]>([]);
    const errorText = ref("");
    const loaded = ref(false);
    const providerFilter = ref("");
    const accountFilter = ref("");
    const search = ref("");
    const resultFilter = ref("");
    const retentionHours = ref(1);
    const now = ref(Date.now());
    const retained = computed(() => records.value.filter(row => Number(row.at) >= now.value - retentionHours.value * 3_600_000));
    const timer = setInterval(() => { now.value = Date.now(); }, 30_000);
    onBeforeUnmount(() => clearInterval(timer));

    const providers = computed(() => [...new Set(retained.value.map((row) => String(row.providerId ?? "")).filter(Boolean))].sort());
    const accounts = computed(() => [...new Set(retained.value.filter((row) => !providerFilter.value || row.providerId === providerFilter.value)
      .map((row) => String(row.accountId ?? "")).filter(Boolean))].sort());
    const rows = computed(() => {
      const query = search.value.trim().toLowerCase();
      return retained.value.filter((row) => {
        if (resultFilter.value && row.success !== (resultFilter.value === "success")) return false;
        if (providerFilter.value && row.providerId !== providerFilter.value) return false;
        if (accountFilter.value && row.accountId !== accountFilter.value) return false;
        if (query && !JSON.stringify(row).toLowerCase().includes(query)) return false;
        return true;
      });
    });

    function pre(value: unknown) {
      if (value === null || value === undefined || value === "") return h("span", { class: "hint" }, "（无）");
      let text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
      if (typeof value === "string" && /^\s*[\[{]/.test(value)) {
        try { text = JSON.stringify(JSON.parse(value), null, 2); } catch { /* Keep partial JSON and streams verbatim. */ }
      }
      return h("pre", { class: "failure-json mono" }, text);
    }

    function stage(title: string, direction: "请求" | "响应", headers: unknown, body: unknown, detail?: unknown) {
      return h("section", { class: "failure-stage" },
        h("h4", {}, title, typeof detail === "number" ? ` · HTTP ${detail}` : ""),
        typeof detail === "string" && detail ? h("p", { class: "hint mono" }, detail) : null,
        headers == null && body == null ? h("p", { class: "hint" }, "未记录此阶段的数据") :
          h("div", { class: "failure-detail-grid" },
            h("div", {}, h("h5", {}, direction + "头"), pre(headers)),
            h("div", {}, h("h5", {}, direction + "体"), pre(body))));
    }

    onMounted(async () => {
      try {
        const response = await pageFetch("api/requests", {});
        const reply = await response.json();
        if (!response.ok || !isObj(reply) || !Array.isArray(reply.requests)) throw new Error(isObj(reply) && typeof reply.error === "string" ? reply.error : "请求记录读取失败");
        records.value = reply.requests.filter((row: unknown): row is PageObject => isObj(row));
        retentionHours.value = reply.retentionHours;
        now.value = Date.now();
      } catch (error) {
        errorText.value = "请求记录读取失败：" + (error as Error).message;
      } finally {
        loaded.value = true;
      }
    });

    return () => h("div", { class: "failures-content" },
      h(PageHead, { title: "请求记录", intro: "查看最近 " + retentionHours.value + " 小时的成功与失败请求，敏感信息已脱敏。保留时长可在全局设置调整。" }),
      h("div", { class: "failure-filters" },
        h(NativeSelect, { "aria-label": "按结果筛选请求记录", value: resultFilter.value, onChange: (event: Event) => { resultFilter.value = (event.target as HTMLSelectElement).value; } },
          h("option", { value: "" }, "全部"), h("option", { value: "success" }, "成功"), h("option", { value: "failure" }, "失败")),
        h(NativeSelect, { "aria-label": "按供应商筛选请求记录", value: providerFilter.value, onChange: (event: Event) => { providerFilter.value = (event.target as HTMLSelectElement).value; accountFilter.value = ""; } },
          h("option", { value: "" }, "全部供应商"), providers.value.map((id) => h("option", { value: id }, id))),
        h(NativeSelect, { "aria-label": "按账号筛选请求记录", value: accountFilter.value, onChange: (event: Event) => { accountFilter.value = (event.target as HTMLSelectElement).value; } },
          h("option", { value: "" }, "全部账号"), accounts.value.map((id) => h("option", { value: id }, id))),
        h(Input, { type: "search", placeholder: "搜索 URL、错误、请求或响应", "aria-label": "搜索请求记录", value: search.value, onInput: (event: Event) => { search.value = (event.target as HTMLInputElement).value; } }),
        h("span", { class: "hint failure-count" }, "请求记录 " + rows.value.length + " / " + retained.value.length + " 条")),
      errorText.value ? h("p", { class: "error-text", role: "alert" }, errorText.value) : null,
      !loaded.value && !errorText.value ? h("div", { class: "loading-state" }, h("span", { class: "spinner", "aria-hidden": "true" }), "正在读取请求记录…") : null,
      loaded.value && !errorText.value ? (rows.value.length
        ? h("div", { class: "failure-list" }, rows.value.map((row) => {
          const at = typeof row.at === "number" ? new Date(row.at) : null;
          const status = typeof row.status === "number" ? `HTTP ${row.status}` : "无 HTTP 状态";
          const contentType = typeof row.contentType === "string" && row.contentType ? row.contentType : "无 Content-Type";
          const message = typeof row.errorMessage === "string" && row.errorMessage ? row.errorMessage : "";
          return h("article", { class: "failure-card" },
            h("div", { class: "failure-card-head" },
              h("div", {}, h("h3", {}, `${row.providerId ?? ""} · ${row.accountId ?? ""}`), h("p", { class: "hint" }, `${at ? at.toLocaleString("zh-CN", { hour12: false }) : ""} · ${row.method ?? ""} ${row.url ?? ""}`)),
              h("span", { class: ["failure-code", { "request-success": row.success }] }, (row.success ? "成功" : "失败 · " + (row.error || "failed")) + " · " + status)),
            !row.success ? h("p", { class: "failure-message" }, message || "无上游错误消息") : null,
            h("p", { class: "hint" }, `Content-Type: ${contentType}`),
            h("details", {}, h("summary", {}, "查看请求与响应详情"),
              h("div", { class: "failure-details" },
                stage("01 入站请求", "请求", row.inboundHeaders, row.inboundBody),
                stage("02 出站请求", "请求", row.requestHeaders, row.requestBody, row.outboundUrl),
                stage("03 上游响应", "响应", row.responseHeaders, row.responseBody, row.upstreamStatus),
                stage("04 网关响应", "响应", row.gatewayHeaders, row.gatewayBody, row.gatewayStatus))));
        }))
        : h(EmptyState, { title: retained.value.length ? "没有符合筛选的请求记录" : "当前时间范围内暂无请求记录", hint: "超出保留时长的记录会自动清理，凭据与认证头会脱敏。", icon: h(Icon, { name: "circle-check", size: 20 }) })) : null);
  },
});
