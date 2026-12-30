globalThis.AutocompactTelegramConfig = {
  problem(value) {
    if (value === undefined) return;
    const path = "telegramAccounts";
    if (!value || typeof value !== "object" || Array.isArray(value)
      || Object.keys(value).some((key) => !["apiId", "apiHash", "accounts", "sessions"].includes(key))) {
      return `${path} 必须是只包含 apiId、apiHash、accounts 和可选 sessions 的对象`;
    }
    const { apiId, apiHash, accounts } = value;
    if (typeof apiId !== "number" || !Number.isInteger(apiId) || apiId < 1 || apiId > 2147483647) return `${path}.apiId 必须是 1 至 2147483647 的整数`;
    if (typeof apiHash !== "string" || !/^[0-9a-f]{32}$/i.test(apiHash)) return `${path}.apiHash 必须是 32 个十六进制字符`;
    if (!Array.isArray(accounts) || !accounts.length) return `${path}.accounts 必须是非空数组`;
    const seen = new Set();
    for (const [index, id] of accounts.entries()) {
      if (typeof id !== "string" || !/^[a-z0-9][a-z0-9_-]*$/.test(id)) return `${path}.accounts[${index}] 只能用小写字母、数字、_ 或 -，且以字母或数字开头`;
      if (seen.has(id)) return `${path}.accounts[${index}] 账号 ID 重复`;
      seen.add(id);
    }
    const { sessions } = value;
    if (sessions === undefined) return;
    if (!sessions || typeof sessions !== "object" || Array.isArray(sessions)) return `${path}.sessions 必须是对象`;
    for (const [id, saved] of Object.entries(sessions)) {
      if (!seen.has(id) || !this.validSession(saved)) return `${path}.sessions 包含未知账号或无效的登录记录`;
    }
  },
  validSession(value) {
    return !!value && typeof value === "object" && Object.keys(value).length === 2
      && typeof value.session === "string" && !!value.session.trim()
      && typeof value.userId === "string" && /^[1-9]\d*$/.test(value.userId);
  },
  pagePort(value) {
    const port = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
    return typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65535 ? port : 37461;
  },
};
