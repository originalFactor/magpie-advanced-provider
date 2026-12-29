// 概览页：按账号显示请求统计（vue-echarts 双折线）、余额与签到状态。
import { computed, defineComponent, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { h } from "./vnode.ts";
import VChart from "vue-echarts";
import Icon from "./icons.ts";
import type { OverviewRange } from "../../lib/service-contract.ts";
import { setOverviewRange, pageFetch, state, showStatus, chrome, isObj } from "./runtime.ts";
import { PageHead, EmptyState } from "./components/page-shell.ts";
import { Button } from "./components/ui/button.ts";

const ranges: [OverviewRange, string][] = [["24h", "24h"], ["7d", "7天"], ["30d", "30天"]];
const bucketMs = 30 * 60 * 1000;

interface Account {
  providerId: string;
  providerName?: string;
  keyId: string;
  accountName?: string;
  history?: { at: number; successCount: number; failureCount: number }[];
  checkin?: PageObject;
  usage?: PageObject;
  balanceEnabled?: boolean;
}

interface BalanceError { message?: string; responseContent?: unknown }

interface AccountCard {
  account: Account;
  chartLabel: string;
  period: string;
  successes: number;
  failures: number;
  option: PageObject;
  lastCheckin: string;
  balanceLines: { kind: "window" | "error" | "text"; text: string; error?: BalanceError }[];
  checkinEligible: boolean;
}

function cssColor(name: string, fallback: string): string {
  try { return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback; } catch { return fallback; }
}

function chartWindow(range: OverviewRange) {
  const now = Date.now();
  const today = new Date(now);
  const halfHourly = range === "24h";
  const bucketCount = halfHourly ? 48 : range === "7d" ? 7 : 30;
  const current = Math.floor(now / bucketMs) * bucketMs;
  const formatter = new Intl.DateTimeFormat("zh-CN", halfHourly
    ? { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }
    : { month: "numeric", day: "numeric" });
  const indices = new Map<number, number>();
  const labels = Array.from({ length: bucketCount }, (_, index) => {
    const offset = bucketCount - 1 - index;
    const start = halfHourly ? current - offset * bucketMs
      : new Date(today.getFullYear(), today.getMonth(), today.getDate() - offset).getTime();
    indices.set(start, index);
    return formatter.format(start);
  });
  const period = halfHourly ? "近24小时" : "近" + bucketCount + "天";
  function indexOf(at: number) {
    if (at > now) return;
    return indices.get(halfHourly ? Math.floor(at / bucketMs) * bucketMs : new Date(at).setHours(0, 0, 0, 0));
  }
  return { labels, period, indexOf, bucketCount, step: halfHourly ? "30分钟" : "1天" };
}

function buildChart(account: Account, window: ReturnType<typeof chartWindow>) {
  const { labels, period, indexOf, bucketCount, step } = window;
  const successSeries = new Array<number>(bucketCount).fill(0);
  const failureSeries = new Array<number>(bucketCount).fill(0);
  for (const sample of Array.isArray(account.history) ? account.history : []) {
    if (!isObj(sample) || typeof sample.at !== "number" || typeof sample.successCount !== "number"
      || typeof sample.failureCount !== "number") continue;
    const index = indexOf(sample.at);
    if (index === undefined) continue;
    successSeries[index] += sample.successCount;
    failureSeries[index] += sample.failureCount;
  }
  const successes = successSeries.reduce((sum, count) => sum + count, 0);
  const failures = failureSeries.reduce((sum, count) => sum + count, 0);
  const label = `${period}（每点${step}）：成功 ${successes} 次，失败 ${failures} 次`;
  const successColor = cssColor("--chart-success", "#6f8b5a");
  const failureColor = cssColor("--chart-failure", "#c0503a");
  const mutedColor = cssColor("--muted-foreground", "#8a8378");
  const gridColor = cssColor("--border", "#e4e0d6");
  const option = {
    animation: false,
    color: [successColor, failureColor],
    grid: { left: 32, right: 8, top: 10, bottom: 22 },
    tooltip: { trigger: "axis", confine: true },
    xAxis: {
      type: "category", data: labels, boundaryGap: false,
      axisLine: { lineStyle: { color: gridColor } }, axisTick: { show: false },
      axisLabel: { fontSize: 10, color: mutedColor, interval: Math.floor(bucketCount / 4) },
    },
    yAxis: {
      type: "value", minInterval: 1, splitNumber: 3,
      splitLine: { lineStyle: { color: gridColor, type: "dashed" } },
      axisLabel: { fontSize: 10, color: mutedColor },
    },
    series: [
      { name: "成功", type: "line", data: successSeries, showSymbol: false, lineStyle: { width: 1.8 }, smooth: false },
      { name: "失败", type: "line", data: failureSeries, showSymbol: false, lineStyle: { width: 1.8 }, smooth: false },
    ],
  };
  return { option, label, period, successes, failures };
}

function checkinText(checkin: PageObject): string {
  const result = isObj(checkin.result) ? checkin.result : undefined;
  if (result) {
    const outcome = String(result.outcome);
    const declared = ["claimed", "done"].includes(outcome) ? "已签到" : outcome;
    return `${declared}${result.message ? `：${result.message}` : ""}`;
  }
  return checkin.eligible ? "尚未查询签到状态" : checkin.enabled ? "未配置签到凭据" : "未启用签到";
}

function balanceLines(usage: unknown): AccountCard["balanceLines"] {
  const result = isObj(usage) ? usage : {};
  const windows = Array.isArray(result.windows) ? result.windows : [];
  const errors = Array.isArray(result.results)
    ? result.results.filter((entry): entry is PageObject => isObj(entry) && isObj(entry.error)).map((entry) => entry.error as PageObject)
    : [];
  const lines: AccountCard["balanceLines"] = [];
  for (const window of windows) if (isObj(window)) lines.push({ kind: "window", text: `${window.name}: ${window.balance}` });
  for (const error of errors) lines.push({ kind: "error", text: typeof error.message === "string" ? error.message : "余额查询失败", error });
  if (!windows.length && !errors.length) {
    lines.push(result.error ? { kind: "text", text: String(result.error) } : { kind: "text", text: "暂无余额数据" });
  }
  return lines;
}

export default defineComponent({
  name: "OverviewPage",
  setup() {
    const accounts = ref<Account[] | null>(null);
    const failed = ref("");
    const refreshing = ref(false);
    const errorDetail = ref<BalanceError | null>(null);
    const dialogOpen = ref(false);
    const dialogEl = ref<HTMLDialogElement | null>(null);
    let timer: ReturnType<typeof setInterval> | undefined;
    let version = 0;

    function syncDialog(open: boolean): void {
      const dialog = dialogEl.value;
      if (!dialog) return;
      if (open) {
        if (dialog.open) return;
        try {
          if (typeof dialog.showModal === "function") { dialog.showModal(); return; }
        } catch { /* 非模态环境回退到 open 属性 */ }
        dialog.open = true;
        dialog.setAttribute("open", "");
      } else {
        if (!dialog.open) return;
        try {
          if (typeof dialog.close === "function") dialog.close();
          else dialog.open = false;
        } catch { dialog.open = false; }
        dialog.removeAttribute("open");
      }
    }
    watch(dialogOpen, syncDialog, { flush: "post" });

    const pending = ref(new Set<string>());
    const identity = (account: Account) => account.providerId + "/" + account.keyId;
    const queued = new Map<string, Account>();
    let running = 0;
    let hostHidden = false;
    const visible = () => !hostHidden && !document.hidden;
    function hide() {
      hostHidden = true;
      queued.clear();
    }
    function show() {
      if (!hostHidden) return;
      hostHidden = false;
      refreshVisible();
    }

    async function refresh(checked?: Account): Promise<void> {
      if (refreshing.value) return;
      refreshing.value = true;
      const current = version;
      try {
        const response = await pageFetch("api/overview", {});
        const reply = await response.json();
        if (!response.ok || !isObj(reply) || !Array.isArray(reply.accounts)) throw new Error(isObj(reply) ? reply.error as string : "概览读取失败");
        if (state.sel.kind !== "overview" || current !== version) return;
        accounts.value = reply.accounts.filter((item): item is Account => isObj(item) && typeof item.providerId === "string" && typeof item.keyId === "string");
        failed.value = "";
        if (checked) {
          if (checked.balanceEnabled) void refreshBalance(checked);
        } else if (visible()) {
          for (const account of accounts.value) {
            const id = identity(account);
            if (account.balanceEnabled && !pending.value.has(id)) queued.set(id, account);
          }
          pollBalances();
        }
      } catch (error) {
        if (state.sel.kind === "overview" && current === version) failed.value = `概览读取失败：${(error as Error).message}`;
      } finally {
        refreshing.value = false;
      }
    }

    function pollBalances() {
      while (running < 4 && queued.size && visible()) {
        const account = queued.values().next().value!;
        running++;
        void refreshBalance(account).finally(() => {
          running--;
          pollBalances();
        });
      }
    }

    async function refreshBalance(account: Account): Promise<void> {
      const id = identity(account);
      queued.delete(id);
      if (pending.value.has(id)) return;
      pending.value.add(id);
      const current = version;
      try {
        const response = await pageFetch("api/usage/refresh", { revision: chrome.revision, providerId: account.providerId, keyId: account.keyId });
        const result = await response.json();
        if (!response.ok || !isObj(result)) throw new Error(isObj(result) && typeof result.error === "string" ? result.error : "余额刷新失败");
        const target = accounts.value?.find(item => identity(item) === id);
        if (current === version && target) target.usage = result;
      } catch (error) {
        const target = accounts.value?.find(item => identity(item) === id);
        if (current === version && target) target.usage = { error: `余额刷新失败：${(error as Error).message}` };
      } finally {
        pending.value.delete(id);
      }
    }

    async function runCheckin(card: AccountCard, target: HTMLButtonElement): Promise<void> {
      target.disabled = true;
      target.textContent = "正在签到…";
      try {
        const response = await pageFetch("api/checkin/run", { revision: chrome.revision, providerId: card.account.providerId, keyId: card.account.keyId });
        const body = await response.json();
        if (!response.ok) throw new Error(isObj(body) && typeof body.error === "string" ? body.error : "签到失败");
        await refresh(card.account);
        target.disabled = !card.checkinEligible;
        target.textContent = "立即签到";
      } catch (error) {
        target.disabled = !card.checkinEligible;
        target.textContent = "立即签到";
        showStatus(`签到失败：${(error as Error).message}`, "error");
      }
    }

    const cards = computed<AccountCard[]>(() => {
      const list = accounts.value ?? [];
      const timeWindow = chartWindow(chrome.overviewRange);
      return list.map((account) => {
        const chart = buildChart(account, timeWindow);
        const checkin = isObj(account.checkin) ? account.checkin : {};
        return {
          account,
          chartLabel: chart.label,
          period: chart.period,
          successes: chart.successes,
          failures: chart.failures,
          option: chart.option,
          lastCheckin: checkinText(checkin),
          get balanceLines() { return balanceLines(account.usage); },
          checkinEligible: checkin.eligible === true,
        };
      });
    });

    function refreshVisible() {
      if (!visible()) queued.clear();
      else void refresh();
    }
    onMounted(() => {
      version++;
      void refresh();
      addEventListener("magpie-hide", hide);
      addEventListener("magpie-show", show);
      document.addEventListener("visibilitychange", refreshVisible);
      timer = setInterval(refreshVisible, 30_000);
    });
    onBeforeUnmount(() => {
      version++;
      removeEventListener("magpie-hide", hide);
      removeEventListener("magpie-show", show);
      document.removeEventListener("visibilitychange", refreshVisible);
      queued.clear();
      clearInterval(timer);
    });

    return () => h("div", { class: "overview-content" },
      h(PageHead, {
        title: "概览",
        intro: "按账号查看请求数、余额与签到状态。近24小时每30分钟统计一次，近7天和近30天按天汇总。",
        actions: [h("div", { class: "overview-ranges", role: "group", "aria-label": "请求统计时间范围" },
          ranges.map(([value, label]) => h("button", {
            type: "button", class: `overview-range${chrome.overviewRange === value ? " active" : ""}`, "aria-pressed": String(chrome.overviewRange === value),
            onClick: () => setOverviewRange(value),
          }, label)))],
      }),
      accounts.value === null && !failed.value ? h("div", { class: "loading-state" }, h("span", { class: "spinner", "aria-hidden": "true" }), "正在读取账号状态…") : null,
      failed.value ? h("p", { class: "error-text", role: "alert" }, failed.value) : null,
      accounts.value && accounts.value.length === 0 ? h("div", { class: "overview-empty" },
        h(EmptyState, { title: "还没有可监控的账号", hint: "先添加并启用供应商账号；状态会在请求经过插件后自动记录。", icon: h(Icon, { name: "activity", size: 20 }) })) : null,
      accounts.value && accounts.value.length ? h("div", { class: "overview-grid" }, cards.value.map((card) => h("article", { class: "overview-account" },
        h("div", { class: "overview-account-head" },
          h("div", {}, h("h3", {}, card.account.accountName ?? card.account.keyId), h("p", { class: "hint" }, `${card.account.providerName ?? card.account.providerId} · ${card.account.keyId}`)),
          h("span", { class: `account-state${card.successes + card.failures ? " good" : ""}` }, card.successes + card.failures ? `${card.period}有请求` : `${card.period}无请求`)),
        h("div", { class: "health-chart", role: "img", "aria-label": card.chartLabel,
          ref: (el: Element | null) => { if (el) (el as Element & { __chartOption?: unknown }).__chartOption = card.option; } },
          h(VChart, { option: card.option, autoresize: true, style: "width:100%;height:100%" })),
        h("div", { class: "health-legend" },
          h("span", { class: "success" }, `成功 ${card.successes}`), h("span", { class: "failure" }, `失败 ${card.failures}`)),
        h("div", { class: "overview-meta" },
          h("div", { class: "overview-checkin" }, h("strong", {}, "签到状态"), h("p", { class: "hint" }, card.lastCheckin),
            h(Button, { variant: "outline", size: "sm", disabled: !card.checkinEligible, "aria-label": `${card.account.accountName} 立即签到`, onClick: (event: MouseEvent) => void runCheckin(card, event.currentTarget as HTMLButtonElement) }, "立即签到")),
          h("div", { class: "overview-balance" },
            h("div", { class: "overview-balance-head" }, h("strong", {}, "余额"),
              h("button", { type: "button", class: pending.value.has(identity(card.account)) ? "icon-button spinning" : "icon-button", disabled: pending.value.has(identity(card.account)), title: `刷新 ${card.account.accountName} 余额`, "aria-label": `刷新 ${card.account.accountName} 余额`,
                onClick: () => refreshBalance(card.account) }, h(Icon, { name: "refresh", size: 14 }))),
            h("div", { class: "overview-balance-values" }, card.balanceLines.map((line) => line.kind === "window"
              ? h("p", { class: "hint" }, line.text)
              : line.kind === "error" ? h("div", { class: "overview-balance-error" },
                h("p", { class: "error-text" }, line.text),
                h(Button, { variant: "link", size: "xs", class: "overview-error-expand", onClick: () => { errorDetail.value = line.error ?? null; dialogOpen.value = true; } }, "展开详情"))
              : h("p", { class: /失败|error/.test(line.text) ? "error-text" : "hint" }, line.text)))))))) : null,
      h("dialog", {
        class: "overview-error-dialog", "aria-labelledby": "overview-error-title",
        ref: (dialog: Element | null) => { dialogEl.value = dialog as HTMLDialogElement | null; if (dialog) syncDialog(dialogOpen.value); },
        onCancel: (event: Event) => { event.preventDefault(); dialogOpen.value = false; },
        onClose: () => { dialogOpen.value = false; },
      },
        h("div", { class: "overview-error-dialog-head" },
          h("h3", { id: "overview-error-title" }, typeof errorDetail.value?.message === "string" ? errorDetail.value.message : "余额查询失败"),
          h(Button, { variant: "outline", size: "sm", onClick: () => { dialogOpen.value = false; } }, "关闭")),
        h("pre", { class: "overview-error-content" }, typeof errorDetail.value?.responseContent === "string" && errorDetail.value.responseContent ? errorDetail.value.responseContent : "（上游没有返回响应内容）")));
  },
});
