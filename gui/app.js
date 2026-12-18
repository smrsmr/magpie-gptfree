// GUI runs in Magpie's sandboxed frame, with a fresh in-memory capability
// sent on every request. Never write input secrets into persistent browser
// storage, query strings, logs, or plugin options.
(() => {
  const $ = (id) => document.getElementById(id);
  const session = document.querySelector('meta[name="gptfree-session"]')?.content || "";
  const labels = {
    standard: "邮箱 + 密码 + 2FA",
    mail_link: "附邮箱链接",
    access_token: "附带 JWT Token",
  };
  const tokenLabels = {
    expired: "Token 过期 · 将自动重登",
    unexpired_unverified: "Token 待服务器验证",
    unknown: "Token 有效期未知",
    not_yet_valid: "Token 尚未生效",
  };
  const poolTokenBadges = {
    unexpired_unverified: { cls: "good", text: "Token 有效（待请求确认）" },
    expired: { cls: "warn", text: "Token 已过期（会自动重登）" },
    missing: { cls: "bad", text: "无可用 Token" },
    unknown: { cls: "warn", text: "Token 状态未知" },
    not_yet_valid: { cls: "warn", text: "Token 尚未生效" },
    invalid: { cls: "bad", text: "Token 格式异常" },
  };
  const stateLabels = {
    authorizing: "正在授权",
    added: "导入成功",
    token_reused: "Token 已验证复用",
    token_expired: "Token 过期",
    token_needs_oauth: "需要 OAuth",
    token_unverified: "需要验证",
    mail_link_ignored: "邮箱链接已识别",
    failed: "授权失败",
  };
  let preview = null, previewSource = "", lastSeq = 0, polling = null, busy = false, poolBusy = false, checkingDraft = false, activeTab = "import";
  const ACCOUNT_FILTERS = [
    { id: "all", label: "全部" },
    { id: "available", label: "可用" },
    { id: "limited", label: "限流" },
    { id: "unchecked", label: "待检测" },
    { id: "error", label: "查询失败" },
    { id: "needs_renew", label: "需续期" },
    { id: "priority", label: "优先" },
  ];
  const ACCOUNT_SORTS = [
    { id: "default", label: "默认排序（优先在前）" },
    { id: "quota_desc", label: "额度从高到低" },
    { id: "quota_asc", label: "额度从低到高" },
    { id: "checked_desc", label: "最近检测" },
    { id: "used_desc", label: "最近使用" },
    { id: "success_desc", label: "成功次数最多" },
    { id: "fail_desc", label: "失败次数最多" },
    { id: "name", label: "按账号名" },
  ];
  const accountView = {
    query: "",
    filter: "all",
    sort: "default",
    page: 1,
    pageSize: 20,
    selected: new Set(),
  };
  let latestAccounts = [];
  let latestQuotaStats = {};
  let latestPoolData = null;
  let accountControls = [];
  let bulkRemoveArmed = false;
  let bulkRemoveArmedKey = "";
  let bulkRemoveTimer = null;
  const jobStates = new Map();
  const rowMessages = new Map();
  // Magpie restarts its plugin host about once an hour (community plugin
  // auto-update). The page outlives that restart, so a request can be refused
  // with an expired page capability. Instead of leaving an error banner for the
  // rest of the session, reload the page once and let it open a fresh one.
  let reconnecting = false;
  function isSessionExpired(message) {
    return /session expired|会话已过期|session/i.test(String(message || ""));
  }
  function reconnectOnce() {
    if (reconnecting) return;
    reconnecting = true;
    notice("插件服务刚刚重启，正在自动重新连接…");
    setTimeout(() => location.reload(), 350);
  }

  function el(tag, className, content) {
    const n = document.createElement(tag);
    if (className) n.className = className;
    if (content != null) n.textContent = String(content);
    return n;
  }
  function notice(message, error = false) {
    const n = $("notice");
    n.textContent = message;
    n.className = "notice" + (error ? " error" : "");
  }
  function hidden(id, yes) { $(id).classList.toggle("hidden", yes); }
  function countTextLines(text) {
    let lines = 0;
    for (const raw of String(text || "").split(/\r?\n/)) {
      const s = raw.trim();
      if (s && !s.startsWith("#") && !s.startsWith("//")) lines++;
    }
    return lines;
  }
  function updateLineCounter() {
    const n = countTextLines($("pasteAccounts").value);
    $("lineCount").textContent = n + " 行有效文本";
  }
  async function api(route, data = undefined) {
    const opts = {
      method: data === undefined ? "GET" : "POST",
      headers: { "X-GPTFree-Session": session },
      cache: "no-store",
      credentials: "omit",
    };
    if (data !== undefined) {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(data);
    }
    let response;
    try { response = await fetch("api/" + route, opts); }
    catch { throw new Error("无法连接本地导入服务，请重新打开 Magpie 插件页面"); }
    let json;
    try { json = await response.json(); }
    catch { throw new Error("本地服务返回无效响应"); }
    if (!response.ok) {
      const error = new Error(json.error || "操作失败");
      error.status = response.status;
      if (response.status === 403 && isSessionExpired(json.error)) reconnectOnce();
      throw error;
    }
    return json;
  }
  function hasDraftChanges() {
    return $("pasteAccounts").value !== previewSource;
  }
  function canStartImport() {
    return $("consent").checked && !!$("pasteAccounts").value.trim();
  }
  function setBusy(next) {
    busy = next;
    $("selectFile").disabled = busy;
    $("fileInput").disabled = busy;
    $("checkPaste").disabled = busy;
    $("clearPaste").disabled = busy;
    $("pasteAccounts").disabled = busy;
    $("skipInvalid").disabled = busy;
    $("proxyInput").disabled = busy;
    $("consent").disabled = busy;
    $("dropzone").classList.toggle("disabled", busy);
    $("startButton").disabled = busy || !canStartImport();
  }
  function renderPreview(rows) {
    const tbody = $("previewRows");
    const nodes = [];
    for (const row of rows) {
      const tr = document.createElement("tr");
      tr.dataset.line = row.line;
      const status = jobStates.get(row.line);
      const cols = [
        "#" + row.line, row.email,
        labels[row.format] || row.format,
        status ? stateLabels[status] || status :
          row.tokenState ? tokenLabels[row.tokenState] || "待验证" : "等待导入",
      ];
      for (const [i, val] of cols.entries()) {
        const td = el("td", i === 3 ? "status-cell" : "", val);
        tr.append(td);
      }
      nodes.push(tr);
    }
    tbody.replaceChildren(...nodes);
  }
  function renderValidation() {
    $("counts").textContent = preview.count + " 条有效 · " +
      preview.duplicates + " 条重复 · " + preview.errors.length + " 条错误";
    const box = $("validation");
    box.replaceChildren();
    if (preview.errors.length) {
      box.append(el("strong", "",
        "以下行存在格式错误，请直接在上方文本框修改对应行，或勾选「跳过格式错误行，仅导入有效账号」："));
      const ul = el("ul");
      for (const e of preview.errors.slice(0, 20))
        ul.append(el("li", "", "第 " + e.line + " 行：" + e.reason));
      box.append(ul);
      hidden("validation", false);
    } else hidden("validation", true);
    renderPreview(preview.rows);
    hidden("previewBox", false);
    setBusy(busy);
  }
  async function previewText(text, sourceLabel = "文本框内容") {
    if (!text || !text.trim()) {
      notice("请先选择 TXT 文件或在文本框输入账号列表", true);
      return false;
    }
    if (new TextEncoder().encode(text).length > 1024 * 1024) {
      notice("账号列表超过 1 MiB，请分批导入", true);
      return false;
    }
    const wasBusy = busy;
    setBusy(true);
    hidden("progressBox", true);
    jobStates.clear();
    preview = null;
    previewSource = text;
    try {
      const data = await api("preview", { text });
      preview = data;
      renderValidation();
      if (data.errors.length && !$("skipInvalid").checked) {
        notice(sourceLabel + " 已加载到文本框（发现 " + data.errors.length + " 行格式错误）：可直接编辑修改后继续，或勾选「跳过格式错误行」", true);
      } else if (data.errors.length) {
        notice(sourceLabel + " 已解析：" + data.count + " 条有效（已选择跳过 " + data.errors.length + " 条错误行），可点击「导入并授权入池」");
      } else {
        notice(sourceLabel + " 已解析（" + data.count + " 条有效），可继续在文本框微调或点击「导入并授权入池」");
      }
      return true;
    } catch (err) {
      hidden("previewBox", true);
      notice(err.message, true);
      return false;
    } finally { setBusy(wasBusy); }
  }
  async function loadText(file) {
    if (busy || !file) return;
    if (file.size > 1024 * 1024) {
      notice("请选择小于 1 MiB 的 TXT 文件", true);
      return;
    }
    if (!/\.txt$/i.test(file.name) && file.type !== "text/plain") {
      notice("请使用 TXT 文件", true);
      return;
    }
    $("fileName").textContent = file.name + " · " + Math.ceil(file.size / 1024) + " KiB（已填入下方文本框，可直接编辑）";
    const text = await file.text();
    // Put loaded file text straight into the editable textarea so malformed lines
    // can be inspected and corrected without re-uploading.
    $("pasteAccounts").value = text;
    updateLineCounter();
    $("pasteAccounts").focus();
    await previewText(text, "TXT 文件");
  }
  function addEvent(entry) {
    const div = el("div", "event");
    div.append(el("span", "event-dot " + entry.state));
    div.append(el("span", "event-account", "第 " + entry.line + " 行 · " + entry.email));
    div.append(el("span", "event-state", stateLabels[entry.state] || entry.state));
    if (entry.reason) div.append(el("span", "event-reason", entry.reason));
    $("events").prepend(div);
    if ($("events").children.length > 100) $("events").lastElementChild.remove();
    if (entry.line) jobStates.set(entry.line, entry.state);
  }
  async function status() {
    let info;
    try { info = await api("status"); }
    catch (err) { stopPolling(); notice(err.message, true); return; }
    if (info.state === "idle") return;
    const incoming = info.events || [];
    if (incoming.length && incoming.at(-1).seq < lastSeq) {
      $("events").replaceChildren();
      lastSeq = 0;
    }
    for (const entry of incoming.filter((event) => event.seq > lastSeq)) addEvent(entry);
    if (incoming.length) lastSeq = incoming.at(-1).seq;
    if (preview?.rows) renderPreview(preview.rows);
    hidden("progressBox", false);
    if (info.state === "running") {
      setBusy(true);
      if (!polling) polling = setInterval(status, 850);
    }
    $("doneCount").textContent = String(info.done || 0);
    $("addedCount").textContent = String(info.result?.added ?? info.added ?? 0);
    $("reusedCount").textContent = String(info.result?.reused ?? info.reused ?? 0);
    $("failedCount").textContent = String(info.result?.failed ?? info.failed ?? 0);
    const percent = Math.round((info.done || 0) / Math.max(1, info.total) * 100);
    $("progressFill").style.width = percent + "%";
    $("progressTrack").setAttribute("aria-valuenow", String(percent));
    $("progressCaption").textContent = (info.done || 0) + " / " + info.total + " · " +
      ({ running: "正在导入", completed: "已完成", canceled: "已取消", error: "导入异常" }[info.state] || "");
    if (info.state !== "running") {
      stopPolling();
      setBusy(false);
      hidden("cancelButton", true);
      hidden("againButton", false);
      await loadPool();
      if (activeTab === "stats") await loadStats();
      if (info.state === "completed") {
        const added = info.result?.added ?? info.added ?? 0;
        const failed = info.result?.failed ?? info.failed ?? 0;
        const skipped = info.result?.invalid ?? 0;
        const providerCount = info.providerCount ?? added;
        if (info.providerConnected === true)
          notice(`导入完成：本次新增/更新 ${added} 个账号（失败 ${failed}${skipped ? `，已跳过错误行 ${skipped}` : ""}），当前已有 ${providerCount} 个账号独立入驻 Magpie Providers`);
        else if (info.providerConnected === false)
          notice(info.message || "账号已入池，但连接 Magpie 号池失败；请检查插件状态", true);
        else
          notice("批量处理完成，可在「我的账号池」与「额度统计」查看账号与详细状态；没有可用账号时不会连接供应商");
      } else notice(info.message || "批量导入已停止，未完成的账号可稍后重试", true);
    }
  }
  function stopPolling() {
    if (polling) clearInterval(polling);
    polling = null;
  }
  async function begin() {
    if (busy || !$("consent").checked) return;
    const text = $("pasteAccounts").value;
    const skipInvalid = $("skipInvalid").checked;
    if (!text.trim()) {
      notice("请先选择 TXT 文件或在文本框输入账号", true);
      return;
    }
    if (hasDraftChanges() || !preview) {
      const ok = await previewText(text, "当前编辑文本");
      if (!ok) return;
    }
    if (!preview || !preview.count) {
      notice("没有可导入的有效账号，请检查文本框内容", true);
      return;
    }
    if (preview.errors.length && !skipInvalid) {
      $("previewBox").scrollIntoView({ behavior: "smooth", block: "nearest" });
      notice("仍有 " + preview.errors.length + " 行格式错误：请直接在上方文本框修改，或勾选「跳过格式错误行，仅导入有效账号」", true);
      return;
    }
    setBusy(true);
    jobStates.clear();
    lastSeq = 0;
    $("events").replaceChildren();
    hidden("progressBox", false);
    hidden("againButton", true);
    hidden("cancelButton", false);
    $("progressFill").style.width = "0%";
    try {
      await api("start", {
        mode: "pool",
        consent: true,
        skipInvalid,
        proxy: $("proxyInput").value.trim(),
      });
      $("progressBox").scrollIntoView({ behavior: "smooth", block: "nearest" });
      stopPolling();
      await status();
      notice("已开始 DSH 风格后台 HTTP 批量登录；成功账号将逐个独立同步到 Magpie Providers 供多账号使用");
    } catch (err) {
      setBusy(false);
      hidden("progressBox", true);
      notice(err.message, true);
    }
  }
  async function cancel() {
    try {
      await api("cancel", {});
      $("cancelButton").disabled = true;
      $("cancelButton").textContent = "正在停止…";
      notice("已请求停止；当前账号的授权操作正在取消");
    } catch (err) { notice(err.message, true); }
  }
  function formatTime(iso, prefix = "更新于 ") {
    if (!iso) return "";
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? "" : prefix + d.toLocaleString();
  }
  function formatRelativeTime(iso) {
    if (!iso) return "";
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return "";
    const diff = Date.now() - ms;
    if (diff < 0) return formatTime(iso, "");
    const sec = Math.floor(diff / 1000);
    if (sec < 45) return "刚刚";
    const min = Math.floor(sec / 60);
    if (min < 60) return Math.max(1, min) + " 分钟前";
    const hr = Math.floor(min / 60);
    if (hr < 24) return hr + " 小时前";
    const day = Math.floor(hr / 24);
    if (day < 7) return day + " 天前";
    return formatTime(iso, "");
  }
  function formatTimeUntil(iso) {
    if (!iso) return "";
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return "";
    const diff = ms - Date.now();
    if (diff <= 0) return "已到期";
    const min = Math.ceil(diff / 60000);
    if (min < 60) return min + " 分钟后";
    const hr = Math.floor(min / 60);
    if (hr < 24) return hr + " 小时后";
    const day = Math.floor(hr / 24);
    return day + " 天后";
  }
  function quotaBadgeInfo(account) {
    const status = account.quotaStatus || (typeof account.imageQuota === "number"
      ? (account.imageQuota === 0 ? "limited" : "available")
      : (account.quotaError ? "error" : "unchecked"));
    if (status === "available") {
      return {
        cls: "good",
        pillText: "生图额度：" + account.imageQuota,
        statusLabel: "可用",
        quotaCell: String(account.imageQuota),
        big: String(account.imageQuota),
        tileLabel: "剩余额度",
        title: account.quotaCheckedAt ? formatTime(account.quotaCheckedAt, "检测于 ") : "上游返回的剩余生图额度",
      };
    }
    if (status === "limited") {
      return {
        cls: "bad",
        pillText: account.cooldownExpired ? "冷却到期 · 待检测 (0)" : "已限流 · 剩余 0",
        statusLabel: account.cooldownExpired ? "待复检" : "限流中",
        quotaCell: "0",
        big: "0",
        tileLabel: account.cooldownExpired ? "待复检" : "限流中",
        title: account.quotaResetAt ? formatTime(account.quotaResetAt, "预计恢复 ") : "上游返回剩余额度为 0",
      };
    }
    if (status === "needs_renew") {
      return {
        cls: "warn",
        pillText: typeof account.imageQuota === "number"
          ? "生图额度：" + account.imageQuota + "（需续期）"
          : "生图额度：需先续期",
        statusLabel: "需续期",
        quotaCell: typeof account.imageQuota === "number" ? String(account.imageQuota) : "—",
        big: typeof account.imageQuota === "number" ? String(account.imageQuota) : "—",
        tileLabel: "需续期",
        title: "Token 已过期，需重新授权后再检测生图额度",
      };
    }
    if (status === "unavailable") {
      return {
        cls: "bad",
        pillText: "无可用 Token",
        statusLabel: "不可用",
        quotaCell: "—",
        big: "—",
        tileLabel: "不可用",
        title: "缺失或异常 Token，请检测/刷新授权",
      };
    }
    if (status === "error") {
      return {
        cls: "warn",
        pillText: "额度查询失败",
        statusLabel: "查询失败",
        quotaCell: "失败",
        big: "!",
        tileLabel: "查询失败",
        title: account.quotaError || "查询 ChatGPT Web 生图额度失败",
      };
    }
    return {
      cls: "neutral",
      pillText: "生图额度：待检测",
      statusLabel: "待检测",
      quotaCell: "待检测",
      big: "—",
      tileLabel: "待检测",
      title: "尚未向 chatgpt.com 查询生图额度，点击检测/刷新获取真实额度",
    };
  }
  const QUOTA_STATUS_WORDS = {
    available: "可用",
    limited: "限流",
    unchecked: "待检测",
    error: "查询失败",
    needs_renew: "需续期",
    unavailable: "不可用",
  };
  function matchesAccountFilter(account, filter) {
    if (filter === "all") return true;
    if (filter === "priority") return account.priority === true;
    if (filter === "needs_renew") return account.quotaStatus === "needs_renew" || account.quotaStatus === "unavailable";
    return account.quotaStatus === filter;
  }
  function filterCounts() {
    const counts = { all: latestAccounts.length };
    for (const f of ACCOUNT_FILTERS) {
      if (f.id !== "all") counts[f.id] = 0;
    }
    for (const account of latestAccounts) {
      for (const f of ACCOUNT_FILTERS) {
        if (f.id !== "all" && matchesAccountFilter(account, f.id)) counts[f.id]++;
      }
    }
    return counts;
  }
  function quotaSortValue(account) {
    return typeof account.imageQuota === "number" && Number.isFinite(account.imageQuota)
      ? account.imageQuota : -1;
  }
  function sortAccountsForView(list) {
    const sorted = list.slice();
    const timeOf = (value) => {
      const ms = Date.parse(value || "");
      return Number.isFinite(ms) ? ms : 0;
    };
    switch (accountView.sort) {
      case "quota_desc":
        sorted.sort((a, b) => {
          const qa = quotaSortValue(a), qb = quotaSortValue(b);
          if (qa < 0 && qb < 0) return 0;
          if (qa < 0) return 1;
          if (qb < 0) return -1;
          return qb - qa;
        });
        break;
      case "quota_asc":
        sorted.sort((a, b) => {
          const qa = quotaSortValue(a), qb = quotaSortValue(b);
          if (qa < 0 && qb < 0) return 0;
          if (qa < 0) return 1;
          if (qb < 0) return -1;
          return qa - qb;
        });
        break;
      case "checked_desc":
        sorted.sort((a, b) => timeOf(b.quotaCheckedAt) - timeOf(a.quotaCheckedAt));
        break;
      case "used_desc":
        sorted.sort((a, b) => timeOf(b.lastUsedAt) - timeOf(a.lastUsedAt));
        break;
      case "success_desc":
        sorted.sort((a, b) => (b.successCalls || 0) - (a.successCalls || 0));
        break;
      case "fail_desc":
        sorted.sort((a, b) => (b.failCalls || 0) - (a.failCalls || 0));
        break;
      case "name":
        sorted.sort((a, b) => String(a.slotLabel || "").localeCompare(String(b.slotLabel || ""), "zh-CN"));
        break;
      default:
        break;
    }
    return sorted;
  }
  function filteredAccounts() {
    const q = accountView.query.trim().toLowerCase();
    const list = latestAccounts.filter((account) => {
      if (!matchesAccountFilter(account, accountView.filter)) return false;
      if (!q) return true;
      const hay = [
        account.slotLabel, account.slotTag, account.email, account.planType,
        account.authType, QUOTA_STATUS_WORDS[account.quotaStatus] || account.quotaStatus,
        account.priority ? "优先" : "",
      ].filter(Boolean).join(" ").toLowerCase();
      return hay.includes(q);
    });
    return sortAccountsForView(list);
  }
  function pagedAccounts(list) {
    const size = Math.max(1, Number(accountView.pageSize) || 20);
    const totalPages = Math.max(1, Math.ceil(list.length / size));
    const page = Math.min(Math.max(1, accountView.page), totalPages);
    accountView.page = page;
    const start = (page - 1) * size;
    return { page, totalPages, start, items: list.slice(start, start + size) };
  }
  function setAccountFilter(filter) {
    accountView.filter = filter;
    accountView.page = 1;
    syncAccountControls();
    renderAccountLists();
  }
  function setAccountSort(sort) {
    accountView.sort = sort;
    accountView.page = 1;
    syncAccountControls();
    renderAccountLists();
  }
  function buildAccountControls(containerId, prefix) {
    const host = $(containerId);
    if (!host) return;
    const chips = el("div", "filter-chips");
    for (const f of ACCOUNT_FILTERS) {
      const btn = el("button", "filter-chip");
      btn.type = "button";
      btn.dataset.filter = f.id;
      btn.setAttribute("aria-pressed", "false");
      btn.append(el("span", "", f.label), el("span", "chip-count", "0"));
      btn.addEventListener("click", () => setAccountFilter(f.id));
      chips.append(btn);
    }
    const tools = el("div", "account-tools");
    const searchBox = el("label", "search-box");
    searchBox.append(el("span", "search-icon", "⌕"));
    const search = el("input", "search-input");
    search.type = "search";
    search.placeholder = "搜索脱敏邮箱 / 槽位 / 状态";
    search.setAttribute("aria-label", "搜索账号");
    search.value = accountView.query;
    search.addEventListener("input", () => {
      accountView.query = search.value;
      accountView.page = 1;
      syncAccountControls();
      renderAccountLists();
    });
    searchBox.append(search);
    const sort = el("select", "toolbar-select");
    sort.setAttribute("aria-label", "排序方式");
    for (const s of ACCOUNT_SORTS) {
      const opt = el("option", "", s.label);
      opt.value = s.id;
      sort.append(opt);
    }
    sort.value = accountView.sort;
    sort.addEventListener("change", () => setAccountSort(sort.value));
    const pageSize = el("select", "toolbar-select");
    pageSize.setAttribute("aria-label", "每页数量");
    for (const n of [10, 20, 50, 100]) {
      const opt = el("option", "", "每页 " + n + " 条");
      opt.value = String(n);
      pageSize.append(opt);
    }
    pageSize.value = String(accountView.pageSize);
    pageSize.addEventListener("change", () => {
      accountView.pageSize = Number(pageSize.value) || 20;
      accountView.page = 1;
      syncAccountControls();
      renderAccountLists();
    });
    tools.append(searchBox, sort, pageSize);
    host.replaceChildren(chips, tools);
    accountControls.push({ prefix, chips, search, sort, pageSize });
    const selectPage = $(prefix + "SelectPage");
    if (selectPage) {
      selectPage.addEventListener("change", () => {
        const { items } = pagedAccounts(filteredAccounts());
        for (const account of items) {
          if (selectPage.checked) accountView.selected.add(account.id);
          else accountView.selected.delete(account.id);
        }
        updateSelectionUI();
      });
    }
  }
  function syncStatCardSelection() {
    const cards = document.querySelectorAll("#statsCards .stat-card");
    if (!cards.length) return;
    const filter = accountView.filter;
    const sort = accountView.sort;
    let activeCard = null;
    if (filter === "available") activeCard = document.querySelector('#statsCards .stat-card[data-stat-filter="available"]');
    else if (filter === "limited") activeCard = document.querySelector('#statsCards .stat-card[data-stat-filter="limited"]');
    else if (filter === "all") {
      if (sort === "success_desc") activeCard = document.querySelector('#statsCards .stat-card[data-stat-sort="success_desc"]');
      else if (sort === "fail_desc") activeCard = document.querySelector('#statsCards .stat-card[data-stat-sort="fail_desc"]');
      else if (sort === "quota_desc") activeCard = document.querySelector('#statsCards .stat-card[data-stat-sort="quota_desc"]');
      else if (sort === "default") activeCard = document.querySelector('#statsCards .stat-card[data-stat-filter="all"]:not([data-stat-sort])');
    }
    for (const card of cards) {
      const on = card === activeCard;
      card.classList.toggle("stat-card-active", on);
      card.setAttribute("aria-pressed", on ? "true" : "false");
    }
  }
  function syncAccountControls() {
    const counts = filterCounts();
    for (const control of accountControls) {
      if (control.search.value !== accountView.query) control.search.value = accountView.query;
      control.sort.value = accountView.sort;
      control.pageSize.value = String(accountView.pageSize);
      for (const btn of control.chips.children) {
        const f = btn.dataset.filter;
        const on = f === accountView.filter;
        btn.classList.toggle("active", on);
        btn.setAttribute("aria-pressed", on ? "true" : "false");
        const count = btn.querySelector(".chip-count");
        if (count) count.textContent = String(counts[f] ?? 0);
      }
    }
    syncStatCardSelection();
  }
  function updateBulkBars() {
    const count = accountView.selected.size;
    const selectedKey = [...accountView.selected].sort().join(",");
    if (bulkRemoveArmed && bulkRemoveArmedKey !== selectedKey) {
      bulkRemoveArmed = false;
      bulkRemoveArmedKey = "";
      if (bulkRemoveTimer) {
        clearTimeout(bulkRemoveTimer);
        bulkRemoveTimer = null;
      }
    }
    for (const bar of [$("poolBulkBar"), $("statsBulkBar")]) {
      if (!bar) continue;
      bar.classList.toggle("hidden", count === 0);
      if (!count) { bar.replaceChildren(); continue; }
      const label = el("strong", "bulk-count", "已选 " + count + " 个账号");
      const refreshBtn = el("button", "btn primary small", "刷新所选额度");
      refreshBtn.type = "button";
      refreshBtn.disabled = poolBusy || busy;
      refreshBtn.addEventListener("click", () => { void bulkRefreshQuota(); });
      const onBtn = el("button", "btn secondary small", "设为优先");
      onBtn.type = "button";
      onBtn.disabled = poolBusy || busy;
      onBtn.addEventListener("click", () => { void bulkSetPriority(true); });
      const offBtn = el("button", "btn secondary small", "取消优先");
      offBtn.type = "button";
      offBtn.disabled = poolBusy || busy;
      offBtn.addEventListener("click", () => { void bulkSetPriority(false); });
      const removeBtn = el("button", "btn danger small", bulkRemoveArmed ? "再次点击确认移除" : "移除所选");
      removeBtn.type = "button";
      removeBtn.disabled = poolBusy || busy;
      removeBtn.addEventListener("click", () => { void handleBulkRemove(); });
      const clearBtn = el("button", "btn ghost small", "取消选择");
      clearBtn.type = "button";
      clearBtn.addEventListener("click", () => { accountView.selected.clear(); updateSelectionUI(); });
      bar.replaceChildren(label, refreshBtn, onBtn, offBtn, removeBtn, clearBtn);
    }
  }
  function updateSelectionUI() {
    const valid = new Set(latestAccounts.map((a) => a.id));
    for (const id of [...accountView.selected]) {
      if (!valid.has(id)) accountView.selected.delete(id);
    }
    document.querySelectorAll(".row-select").forEach((input) => {
      const id = input.dataset.id;
      const checked = accountView.selected.has(id);
      input.checked = checked;
      const row = input.closest(".account-row, tr");
      if (row) row.classList.toggle("is-selected", checked);
    });
    const { items } = pagedAccounts(filteredAccounts());
    const selectedOnPage = items.filter((a) => accountView.selected.has(a.id)).length;
    for (const id of ["poolSelectPage", "statsSelectPage"]) {
      const cb = $(id);
      if (!cb) continue;
      cb.checked = items.length > 0 && selectedOnPage === items.length;
      cb.indeterminate = selectedOnPage > 0 && selectedOnPage < items.length;
      cb.disabled = items.length === 0 || poolBusy;
    }
    updateBulkBars();
  }
  async function bulkRefreshQuota() {
    if (poolBusy || busy || !accountView.selected.size) return;
    notice("正在刷新所选 " + accountView.selected.size + " 个账号的生图额度…");
    await refreshAccounts({ ids: [...accountView.selected], quotaOnly: true });
  }
  async function bulkSetPriority(priority) {
    if (poolBusy || busy || !accountView.selected.size) return;
    setPoolBusyState(true);
    try {
      const ids = [...accountView.selected];
      notice("正在更新所选 " + ids.length + " 个账号的优先状态…");
      const res = await api("priority", { ids, priority });
      await loadPool();
      notice("已将 " + (res.updated ?? ids.length) + " 个账号" + (priority ? "设为优先" : "取消优先"));
    } catch (err) {
      notice(err.message, true);
    } finally {
      setPoolBusyState(false);
    }
  }
  async function handleBulkRemove() {
    if (poolBusy || busy || !accountView.selected.size) return;
    if (!bulkRemoveArmed) {
      bulkRemoveArmed = true;
      bulkRemoveArmedKey = [...accountView.selected].sort().join(",");
      updateBulkBars();
      if (bulkRemoveTimer) clearTimeout(bulkRemoveTimer);
      bulkRemoveTimer = setTimeout(() => {
        bulkRemoveArmed = false;
        bulkRemoveArmedKey = "";
        bulkRemoveTimer = null;
        updateBulkBars();
      }, 3500);
      return;
    }
    if (bulkRemoveTimer) {
      clearTimeout(bulkRemoveTimer);
      bulkRemoveTimer = null;
    }
    bulkRemoveArmed = false;
    bulkRemoveArmedKey = "";
    setPoolBusyState(true);
    try {
      const ids = [...accountView.selected];
      notice("正在移除所选 " + ids.length + " 个账号…");
      const res = await api("remove", { ids });
      accountView.selected.clear();
      await loadPool();
      if (res.connectionError) notice("所选账号已移除，但 Magpie 供应商状态同步失败", true);
      else if (res.providerConnected === false) notice("已移除所选 " + (res.removedCount ?? ids.length) + " 个账号，GPT号池已自动断开");
      else notice("已移除所选 " + (res.removedCount ?? ids.length) + " 个账号，其余账号将继续轮询工作");
    } catch (err) {
      notice(err.message, true);
    } finally {
      setPoolBusyState(false);
    }
  }
  function renderPagination(containerId, list, pageInfo) {
    const host = $(containerId);
    if (!host) return;
    if (!list.length) {
      host.classList.add("hidden");
      host.replaceChildren();
      return;
    }
    host.classList.remove("hidden");
    const from = pageInfo.start + 1;
    const to = pageInfo.start + pageInfo.items.length;
    const info = el("span", "pagination-info",
      "显示第 " + from + "–" + to + " 条 · 共 " + list.length + " 条" +
      (latestAccounts.length > list.length ? "（总计 " + latestAccounts.length + " 个账号）" : ""));
    const buttons = el("div", "pagination-buttons");
    const prev = el("button", "page-btn", "上一页");
    prev.type = "button";
    prev.disabled = pageInfo.page <= 1;
    prev.addEventListener("click", () => {
      accountView.page = pageInfo.page - 1;
      syncAccountControls();
      renderAccountLists();
    });
    const current = el("span", "page-current", pageInfo.page + " / " + pageInfo.totalPages);
    const next = el("button", "page-btn", "下一页");
    next.type = "button";
    next.disabled = pageInfo.page >= pageInfo.totalPages;
    next.addEventListener("click", () => {
      accountView.page = pageInfo.page + 1;
      syncAccountControls();
      renderAccountLists();
    });
    buttons.append(prev, current, next);
    host.replaceChildren(info, buttons);
  }
  function renderPoolList(list, pageInfo) {
    const host = $("poolList");
    if (!host) return;
    const head = $("poolListHead");
    if (!latestAccounts.length) {
      if (head) head.classList.add("hidden");
      host.replaceChildren(el("div", "empty", "独立号池暂无账号。请在「批量导入」进行网页登录授权或批量导入 TXT 账号。"));
      return;
    }
    if (!list.length) {
      if (head) head.classList.add("hidden");
      const empty = el("div", "empty");
      empty.append(el("div", "", "没有符合当前筛选条件的账号"));
      const reset = el("button", "btn secondary small", "清除筛选");
      reset.type = "button";
      reset.style.marginTop = "10px";
      reset.addEventListener("click", () => {
        accountView.query = "";
        accountView.filter = "all";
        accountView.sort = "default";
        accountView.page = 1;
        syncAccountControls();
        renderAccountLists();
      });
      empty.append(reset);
      host.replaceChildren(empty);
      return;
    }
    if (head) head.classList.remove("hidden");
    const rows = pageInfo.items.map((account) => {
      const selected = accountView.selected.has(account.id);
      const item = el("div", "account-row" +
        (account.priority ? " is-priority" : "") +
        (selected ? " is-selected" : ""));
      item.dataset.accountId = account.id;
      const check = el("label", "row-check");
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.className = "row-select";
      cb.dataset.id = account.id;
      cb.checked = selected;
      cb.setAttribute("aria-label", "选择账号 " + (account.slotLabel || account.email));
      cb.addEventListener("change", () => {
        if (cb.checked) accountView.selected.add(account.id);
        else accountView.selected.delete(account.id);
        updateSelectionUI();
      });
      check.append(cb);
      item.append(check);

      const left = el("div", "account-main");
      if (account.updatedAt) left.title = formatTime(account.updatedAt);
      const head = el("div", "account-head");
      head.append(el("strong", "", account.slotLabel || account.email));
      if (account.priority) head.append(el("span", "pill priority", "优先"));
      if (account.authType === "oauth") head.append(el("span", "pill oauth", "网页授权"));
      const badge = poolTokenBadges[account.tokenState] || (account.hasAccess
        ? poolTokenBadges.unexpired_unverified
        : poolTokenBadges.missing);
      head.append(el("span", "pill " + badge.cls, badge.text));
      if (account.planType) head.append(el("span", "pill plan", account.planType.toUpperCase()));
      left.append(head);

      const meta = el("div", "account-meta");
      const usageChip = el("span", "meta-chip",
        (account.successCalls || account.failCalls)
          ? "成功 " + (account.successCalls || 0) + " · 失败 " + (account.failCalls || 0)
          : "尚未使用");
      meta.append(usageChip);
      if (account.lastUsedAt) {
        const chip = el("span", "meta-chip", "最近使用 " + formatRelativeTime(account.lastUsedAt));
        chip.title = formatTime(account.lastUsedAt);
        meta.append(chip);
      }
      if (account.quotaCheckedAt) {
        const chip = el("span", "meta-chip", "检测于 " + formatRelativeTime(account.quotaCheckedAt));
        chip.title = formatTime(account.quotaCheckedAt);
        meta.append(chip);
      }
      if (account.quotaResetAt && account.quotaStatus === "limited") {
        const chip = el("span", "meta-chip warn",
          account.cooldownExpired ? "冷却到期 · 可复检" : "预计 " + formatTimeUntil(account.quotaResetAt) + "恢复");
        chip.title = formatTime(account.quotaResetAt);
        meta.append(chip);
      }
      if (account.quotaError) {
        const chip = el("span", "meta-chip bad", "额度错误");
        chip.title = account.quotaError;
        meta.append(chip);
      }
      const rowMessage = rowMessages.get(account.id);
      if (rowMessage) meta.append(el("span", "meta-chip", rowMessage));
      left.append(meta);
      item.append(left);

      const q = quotaBadgeInfo(account);
      const quota = el("div", "account-quota " + q.cls);
      quota.append(el("strong", "", q.big), el("span", "", q.tileLabel));
      if (q.title) quota.title = q.title;
      item.append(quota);

      const side = el("div", "account-side");
      const controls = el("div", "account-buttons");
      const priorityLabel = document.createElement("label");
      priorityLabel.className = "priority-switch";
      priorityLabel.title = "开启后该账号将加入优先号池，生图与对话请求会优先调度";
      const priorityInput = document.createElement("input");
      priorityInput.type = "checkbox";
      priorityInput.checked = account.priority === true;
      priorityInput.setAttribute("aria-label", "优先使用该账号");
      priorityInput.addEventListener("change", async () => {
        const nextPriority = priorityInput.checked;
        priorityLabel.classList.add("busy");
        priorityInput.disabled = true;
        try {
          await api("priority", { id: account.id, priority: nextPriority });
          await loadPool();
          notice(nextPriority ? "已开启优先使用，该账号已加入优先号池" : "已关闭优先使用，该账号已移出优先号池");
        } catch (err) {
          priorityInput.checked = !nextPriority;
          notice("更新优先状态失败：" + err.message, true);
        } finally {
          priorityLabel.classList.remove("busy");
          priorityInput.disabled = false;
        }
      });
      priorityLabel.append(
        priorityInput,
        el("span", "switch-track", ""),
        el("span", "switch-label", "优先使用"),
      );
      const refresh = el("button", "btn secondary small row-action", "检测/刷新");
      refresh.type = "button";
      refresh.disabled = poolBusy;
      refresh.title = "检测 Token 并刷新生图额度";
      refresh.addEventListener("click", async () => {
        refresh.textContent = "处理中…";
        refresh.disabled = true;
        await refreshAccounts({ id: account.id, force: account.tokenState !== "unexpired_unverified" });
      });
      const remove = el("button", "btn secondary small row-action", "移除");
      remove.type = "button";
      remove.disabled = poolBusy;
      let confirming = false;
      remove.addEventListener("click", async () => {
        if (!confirming) {
          confirming = true;
          remove.classList.add("danger");
          remove.textContent = "确认移除";
          return;
        }
        remove.disabled = true;
        try {
          const removed = await api("remove", { id: account.id });
          rowMessages.delete(account.id);
          await loadPool();
          if (removed.connectionError)
            notice("账号已移除，但 Magpie 供应商状态同步失败", true);
          else if (removed.providerConnected === false)
            notice("最后一个账号已移除，GPT号池已自动断开");
          else
            notice("账号已从本地号池移除，其余账号将继续轮询工作");
        }
        catch (err) { notice(err.message, true); remove.disabled = false; }
      });
      controls.append(priorityLabel, refresh, remove);
      side.append(controls);
      item.append(side);
      return item;
    });
    host.replaceChildren(...rows);
  }
  function renderStatsRows(list, pageInfo) {
    const tbody = $("statsRows");
    if (!tbody) return;
    if (!latestAccounts.length) {
      const tr = el("tr");
      const td = el("td", "stats-empty", "号池暂无账号，暂无额度统计明细。");
      td.colSpan = 8;
      tr.append(td);
      tbody.replaceChildren(tr);
      return;
    }
    if (!list.length) {
      const tr = el("tr");
      const td = el("td", "stats-empty", "没有符合当前筛选条件的账号");
      td.colSpan = 8;
      tr.append(td);
      tbody.replaceChildren(tr);
      return;
    }
    const maxQuota = Math.max(1, ...latestAccounts.map((a) => quotaSortValue(a)).filter((n) => n > 0));
    const rows = pageInfo.items.map((account) => {
      const tr = el("tr");
      const selected = accountView.selected.has(account.id);
      tr.classList.toggle("is-selected", selected);
      const checkTd = el("td", "check-cell");
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.className = "row-select table-check";
      cb.dataset.id = account.id;
      cb.checked = selected;
      cb.setAttribute("aria-label", "选择账号 " + (account.slotLabel || account.email));
      cb.addEventListener("change", () => {
        if (cb.checked) accountView.selected.add(account.id);
        else accountView.selected.delete(account.id);
        updateSelectionUI();
      });
      checkTd.append(cb);
      tr.append(checkTd);

      const q = quotaBadgeInfo(account);
      const nameTd = el("td", "account-cell");
      const labelParts = String(account.slotLabel || account.email || "").split(" · ");
      nameTd.append(el("strong", "", labelParts[0] || account.email || ""));
      if (labelParts[1]) nameTd.append(el("div", "cell-sub", "槽位 " + labelParts[1]));
      if (account.priority) nameTd.append(" ", el("span", "pill priority", "优先"));
      tr.append(nameTd);

      const planTd = el("td");
      planTd.append(el("span", "pill " + (account.planType ? "plan" : "neutral"),
        account.planType ? account.planType.toUpperCase() : "未知"));
      tr.append(planTd);

      const statusTd = el("td");
      statusTd.append(el("span", "pill " + q.cls, q.statusLabel));
      if (account.quotaResetAt && account.quotaStatus === "limited") {
        const resetSub = el("div", "cell-sub",
          account.cooldownExpired ? "冷却到期" : "约 " + formatTimeUntil(account.quotaResetAt) + "恢复");
        resetSub.title = formatTime(account.quotaResetAt);
        statusTd.append(resetSub);
      }
      tr.append(statusTd);

      const quotaTd = el("td", "quota-num");
      const quotaCell = el("div", "quota-cell");
      quotaCell.append(el("strong", "", typeof account.imageQuota === "number"
        ? String(account.imageQuota) : "—"));
      if (typeof account.imageQuota === "number") {
        const bar = el("span", "quota-bar " + q.cls);
        const fill = el("i");
        fill.style.width = Math.round(Math.min(100, (account.imageQuota / maxQuota) * 100)) + "%";
        bar.append(fill);
        quotaCell.append(bar);
        quotaCell.title = "相对当前号池最高剩余额度（" + maxQuota + "）";
      } else if (q.title) {
        quotaCell.title = q.title;
      }
      quotaTd.append(quotaCell);
      tr.append(quotaTd);

      const callsTd = el("td");
      callsTd.append(el("span", "usage-strong",
        "成功 " + (account.successCalls || 0) + " · 失败 " + (account.failCalls || 0)));
      const usedSub = account.lastUsedAt
        ? "最近使用 " + formatRelativeTime(account.lastUsedAt)
        : "尚未使用";
      const usedEl = el("div", "cell-sub", usedSub);
      if (account.lastUsedAt) usedEl.title = formatTime(account.lastUsedAt);
      callsTd.append(usedEl);
      tr.append(callsTd);

      const checkedText = account.quotaCheckedAt
        ? formatRelativeTime(account.quotaCheckedAt)
        : (account.quotaError ? "查询失败" : "尚未检测");
      const checkedTd = el("td", "muted checked-cell", checkedText);
      if (account.quotaCheckedAt) checkedTd.title = formatTime(account.quotaCheckedAt);
      if (account.quotaError) checkedTd.title = account.quotaError;
      tr.append(checkedTd);

      const actTd = el("td");
      const btn = el("button", "btn secondary small row-action", "检测额度");
      btn.type = "button";
      btn.disabled = poolBusy;
      btn.addEventListener("click", async () => {
        btn.textContent = "检测中…";
        btn.disabled = true;
        await refreshAccounts({
          id: account.id,
          quotaOnly: true,
          force: account.tokenState !== "unexpired_unverified",
        });
      });
      actTd.append(btn);
      tr.append(actTd);
      return tr;
    });
    tbody.replaceChildren(...rows);
  }
  function renderAccountLists() {
    const list = filteredAccounts();
    const pageInfo = pagedAccounts(list);
    renderPoolList(list, pageInfo);
    renderStatsRows(list, pageInfo);
    renderPagination("poolPagination", list, pageInfo);
    renderPagination("statsPagination", list, pageInfo);
    const meta = $("poolVisibleMeta");
    if (meta) {
      meta.textContent = list.length
        ? (list.length === latestAccounts.length
          ? "共 " + list.length + " 个账号"
          : "匹配 " + list.length + " 个账号（号池共 " + latestAccounts.length + " 个）")
        : (latestAccounts.length ? "没有符合条件的账号" : "");
    }
    syncAccountControls();
    updateSelectionUI();
  }
  function setPoolBusyState(next) {
    poolBusy = next;
    const hasRows = latestAccounts.length > 0;
    $("refreshAllPool").disabled = poolBusy || !hasRows;
    if ($("syncProviders")) $("syncProviders").disabled = poolBusy;
    if ($("refreshStatsQuota")) $("refreshStatsQuota").disabled = poolBusy || !hasRows;
    if ($("reloadStats")) $("reloadStats").disabled = poolBusy;
    document.querySelectorAll("#poolList .row-action, #statsRows .row-action").forEach((btn) => {
      btn.disabled = poolBusy;
    });
    updateBulkBars();
  }
  async function refreshAccounts(payload) {
    if (poolBusy || busy) return;
    setPoolBusyState(true);
    try {
      const proxy = ($("poolProxyInput").value || $("statsProxyInput")?.value || $("proxyInput").value || "").trim();
      const res = await api("accounts/refresh", { ...payload, proxy });
      const quotaOnly = payload?.quotaOnly === true;
      for (const item of res.results || []) {
        if (quotaOnly) {
          if (item.quotaOk) {
            rowMessages.set(item.id, "最新生图额度：剩余 " + (item.imageQuota ?? 0));
          } else {
            rowMessages.set(item.id, "额度查询失败：" + (item.quotaError || item.reason || "请检查代理或网络"));
          }
        } else if (item.status === "valid") {
          rowMessages.set(
            item.id,
            item.quotaOk === true
              ? "上次检测：Token 有效 · 生图额度 " + (item.imageQuota ?? 0)
              : item.quotaOk === false
                ? "Token 有效 · 额度查询失败：" + (item.quotaError || "请检查代理")
                : "上次检测：有效可用",
          );
        } else if (item.status === "renewed") {
          rowMessages.set(
            item.id,
            item.quotaOk === true
              ? "已续期 Token · 生图额度 " + (item.imageQuota ?? 0)
              : item.quotaOk === false
                ? "已续期 Token · 额度查询失败：" + (item.quotaError || "请检查代理")
                : "上次刷新：已重新授权并更新 Token",
          );
        } else {
          rowMessages.set(item.id, "上次刷新失败：" + (item.reason || "请检查网络或账号状态"));
        }
      }
      if (activeTab === "stats") {
        await loadStats();
      } else {
        await loadPool();
      }
      if (quotaOnly) {
        if (res.failed > 0 && res.quotaChecked === 0) {
          const detail = res.results?.[0]?.quotaError || res.results?.[0]?.reason || "请检查代理或账号状态";
          notice("额度检测失败：" + res.failed + " 个账号查询失败（" + detail + "）", true);
        } else {
          const totalQ = res.quotaStats?.totalQuota ?? 0;
          notice(`额度检测完成：已更新 ${res.quotaChecked ?? (res.valid + res.renewed)} 个账号 · 当前可用总剩余额度 ${totalQ}${res.failed ? ` · 失败 ${res.failed} 个` : ""}`);
        }
      } else if (res.failed > 0 && res.renewed === 0 && res.valid === 0) {
        notice("检测完成：" + res.failed + " 个账号刷新失败，请检查代理或账号状态", true);
      } else if (res.quotaFailed > 0) {
        notice(`检测完成：有效 ${res.valid} · 续期 ${res.renewed}（其中 ${res.quotaFailed} 个账号生图额度查询失败，请检查 chatgpt.com 代理连通性）`);
      } else {
        const extra = res.quotaChecked > 0 ? ` · 生图总剩余额度 ${res.quotaStats?.totalQuota ?? 0}` : "";
        notice(`检测完成：有效 ${res.valid} 个 · 续期 ${res.renewed} 个 · 失败 ${res.failed} 个${extra}`);
      }
    } catch (err) {
      notice(err.message, true);
    } finally {
      setPoolBusyState(false);
    }
  }
  async function syncProvidersNow() {
    if (poolBusy || busy) return;
    setPoolBusyState(true);
    try {
      const res = await api("sync", {});
      await loadPool();
      if (res.connected)
        notice(`已将 ${res.count} 个账号分别同步到 Magpie Providers，可在 Providers 中独立勾选、设为首选与轮询`);
      else
        notice("当前号池暂无可用账号，已清理 Providers 中的空号池条目");
    } catch (err) {
      notice(err.message, true);
    } finally {
      setPoolBusyState(false);
    }
  }
  async function loadPendingDraft() {
    if (busy || checkingDraft) return;
    checkingDraft = true;
    try {
      const draft = await api("draft");
      if (!draft?.hasDraft || typeof draft.text !== "string" || busy) return;
      tab("import");
      $("pasteAccounts").value = draft.text;
      $("fileName").textContent = (draft.filename || "accounts.txt") + "（已预加载，可直接在下方编辑修正）";
      updateLineCounter();
      await previewText(draft.text, "预加载的 TXT 文件");
      $("pasteAccounts").focus();
    } catch {
      // Ignore transient errors when polling pending drafts.
    } finally {
      checkingDraft = false;
    }
  }
  function renderStatsView(data) {
    const qs = data?.quotaStats || {};
    const accounts = Array.isArray(data?.accounts) ? data.accounts : [];
    const totalAccounts = Number(qs.total ?? accounts.length ?? 0);
    const activeAccounts = Number(qs.active ?? 0);
    const limitedAccounts = Number(qs.limited ?? 0);
    const uncheckedAccounts = Number(qs.unchecked ?? 0);
    const erroredAccounts = Number(qs.errored ?? 0);
    const totalQuota = Number(qs.totalQuota ?? 0);
    const totalSuccess = Number(qs.totalSuccess ?? 0);
    const totalFail = Number(qs.totalFail ?? 0);

    $("statTotalAccounts").textContent = String(totalAccounts);
    $("statActiveAccounts").textContent = String(activeAccounts);
    $("statLimitedAccounts").textContent = String(limitedAccounts);
    $("statTotalQuota").textContent = (totalAccounts && qs.checked === 0 && totalQuota === 0)
      ? (erroredAccounts > 0 ? "—" : "待检测")
      : String(totalQuota);
    $("statTotalSuccess").textContent = String(totalSuccess);
    $("statTotalFail").textContent = String(totalFail);
    $("statQuotaNote").textContent = uncheckedAccounts > 0
      ? `尚有 ${uncheckedAccounts} 个账号未检测额度`
      : erroredAccounts > 0
        ? `其中 ${erroredAccounts} 个账号额度查询失败`
        : "从上游状态接口读取";
    $("statsMeta").textContent = totalAccounts
      ? `共 ${totalAccounts} 个账号 · 可用 ${activeAccounts} · 限流 ${limitedAccounts} · 待检测 ${uncheckedAccounts}${erroredAccounts ? ` · 查询失败 ${erroredAccounts}` : ""}`
      : "号池暂无账号 · 请先在「批量导入」添加账号";

    if ($("refreshStatsQuota")) {
      $("refreshStatsQuota").disabled = poolBusy || !accounts.length;
    }

    const hint = $("statsHint");
    if (!accounts.length) {
      hint.classList.add("hidden");
      hint.textContent = "";
    } else if (erroredAccounts > 0 && activeAccounts === 0) {
      hint.classList.remove("hidden");
      hint.textContent = "部分或全部账号查询生图额度失败：登录走 auth.openai.com，而生图额度查询需访问 chatgpt.com。请确认本机 HTTP(S) 代理可访问 chatgpt.com 后点击「刷新全部额度」。";
    } else if (uncheckedAccounts > 0) {
      hint.classList.remove("hidden");
      hint.textContent = `当前有 ${uncheckedAccounts} 个账号尚未获取 chatgpt.com 生图额度，可点击右上角「刷新全部额度」实时检测（不会伪造或估算数值）。`;
    } else if (totalAccounts > 0 && limitedAccounts === totalAccounts) {
      hint.classList.remove("hidden");
      hint.textContent = "上游返回所有账号当前生图剩余额度均为 0（已限流）。请等待官方配额恢复或补充新账号。";
    } else {
      hint.classList.add("hidden");
      hint.textContent = "";
    }
  }
  function renderPoolView(data) {
    $("poolCount").textContent = data.total;
    const summary = data.summary || { total: data.total, valid: 0, needsRenew: 0 };
    const qs = data.quotaStats || {};
    if (data.total) {
      const quotaSeg = qs.checked > 0
        ? ` · 生图可用 ${qs.active ?? 0} · 限流 ${qs.limited ?? 0} · 剩余额度 ${qs.totalQuota ?? 0}`
        : ` · 生图额度待检测`;
      const priorityCount = data.priorityCount ?? data.accounts.filter((a) => a.priority).length;
      const prioritySeg = priorityCount > 0
        ? ` · 优先号池 ${priorityCount}`
        : "";
      $("poolSummary").textContent =
        `共 ${summary.total} 个入池账号 · 有效 ${summary.valid} · 待续期/异常 ${summary.needsRenew}${prioritySeg}${quotaSeg}`;
    } else {
      $("poolSummary").textContent = "号池暂无账号 · 请先导入账号";
    }
  }
  function applySnapshot(data) {
    const accounts = Array.isArray(data?.accounts) ? data.accounts : [];
    latestAccounts = accounts;
    latestQuotaStats = data?.quotaStats || data?.summary || {};
    const validIds = new Set(accounts.map((a) => a.id));
    for (const id of [...accountView.selected]) {
      if (!validIds.has(id)) accountView.selected.delete(id);
    }
    const total = data?.total ?? accounts.length;
    const qs = latestQuotaStats;
    let valid = 0, needsRenew = 0, priorityCount = 0;
    for (const account of accounts) {
      if (account.tokenState === "unexpired_unverified") valid++;
      else needsRenew++;
      if (account.priority) priorityCount++;
    }
    const poolData = {
      total,
      priorityCount: data?.priorityCount ?? priorityCount,
      sweepRunning: data?.sweepRunning === true,
      summary: data?.summary && typeof data.summary.valid === "number"
        ? data.summary : { total, valid, needsRenew },
      quotaStats: qs,
      accounts,
    };
    latestPoolData = poolData;
    renderPoolView(poolData);
    renderStatsView(poolData);
    renderAccountLists();
    setPoolBusyState(poolBusy);
  }
  let poolSweepRefreshTimer = null;
  let lastPoolRefreshAt = 0;
  function scheduleSweepFollowup(sweepRunning) {
    if (poolSweepRefreshTimer) {
      clearTimeout(poolSweepRefreshTimer);
      poolSweepRefreshTimer = null;
    }
    if (sweepRunning && !poolBusy && !busy) {
      poolSweepRefreshTimer = setTimeout(() => {
        poolSweepRefreshTimer = null;
        void loadPool();
      }, 3000);
    }
  }
  async function loadPool() {
    lastPoolRefreshAt = Date.now();
    try {
      const data = await api("accounts");
      applySnapshot(data);
      scheduleSweepFollowup(data.sweepRunning === true);
    } catch (err) {
      $("poolList").replaceChildren(el("p", "muted", "无法读取号池：" + err.message));
    }
  }
  async function loadStats() {
    try {
      const data = await api("stats");
      applySnapshot(data);
    } catch (err) {
      $("statsMeta").textContent = "无法读取额度统计：" + err.message;
    }
  }
  function tab(next) {
    activeTab = next;
    document.querySelectorAll(".tab").forEach((button) => {
      const selected = button.dataset.tab === next;
      button.classList.toggle("active", selected);
      button.setAttribute("aria-selected", selected ? "true" : "false");
    });
    hidden("importPanel", next !== "import");
    hidden("poolPanel", next !== "pool");
    hidden("statsPanel", next !== "stats");
    hidden("policyPanel", next !== "policy");
    if (next === "pool") loadPool();
    if (next === "stats") loadStats();
    if (next === "policy") { loadPolicy(); loadLogs(); }
  }

  // --- rotation strategy + scheduled sweep -------------------------------
  let policyState = null;

  function renderStrategyCards(strategies, selected) {
    const host = $("strategyCards");
    host.replaceChildren(...strategies.map((strategy) => {
      const card = el("button", "strategy-card");
      card.type = "button";
      card.dataset.strategy = strategy.id;
      card.setAttribute("role", "radio");
      const isOn = strategy.id === selected;
      card.classList.toggle("selected", isOn);
      card.setAttribute("aria-checked", isOn ? "true" : "false");
      const title = el("div", "strategy-name");
      title.append(el("span", "tick", "✓"), el("span", "", strategy.name));
      card.append(title, el("div", "strategy-detail", strategy.detail));
      card.addEventListener("click", () => {
        host.querySelectorAll(".strategy-card").forEach((node) => {
          const on = node === card;
          node.classList.toggle("selected", on);
          node.setAttribute("aria-checked", on ? "true" : "false");
        });
        if (policyState) policyState.settings.rotation.strategy = strategy.id;
      });
      return card;
    }));
  }

  function sweepHintText(settings, sweep) {
    const parts = [];
    parts.push(sweep?.running ? "巡检正在运行…" : "巡检空闲");
    if (!settings.sweep.enabled) parts.push("已关闭定时巡检");
    else if (settings.sweep.intervalMinutes === 0) parts.push("只在插件启动时跑一次");
    else parts.push(`每 ${settings.sweep.intervalMinutes} 分钟检查一次`);
    parts.push(`跳过 ${settings.sweep.staleAfterMinutes} 分钟内已检测过的账号`);
    return parts.join(" · ");
  }

  function applyPolicyToForm(data) {
    policyState = data;
    const settings = data.settings;
    renderStrategyCards(data.strategies || [], settings.rotation.strategy);
    $("skipRateLimited").checked = settings.rotation.skipRateLimited;
    $("respectPreferredSlot").checked = settings.rotation.respectPreferredSlot;
    $("sweepEnabled").checked = settings.sweep.enabled;
    $("sweepPauseDuringImport").checked = settings.sweep.pauseDuringImport;
    $("sweepInterval").value = String(settings.sweep.intervalMinutes);
    $("sweepStale").value = String(settings.sweep.staleAfterMinutes);
    $("sweepHint").textContent = sweepHintText(settings, data.sweep);
    const strategy = (data.strategies || []).find((s) => s.id === settings.rotation.strategy);
    $("policyHint").textContent = strategy
      ? `当前生效：${strategy.name}。${settings.rotation.skipRateLimited ? "限流账号自动排到队尾。" : "注意：已关闭跳过限流账号，耗尽额度的账号仍可能被尝试。"}`
      : "";
  }

  async function loadPolicy() {
    try {
      applyPolicyToForm(await api("settings"));
    } catch (err) {
      $("policyHint").textContent = "无法读取策略设置：" + err.message;
    }
  }

  async function savePolicy() {
    if (!policyState) return;
    const next = {
      rotation: {
        strategy: policyState.settings.rotation.strategy,
        skipRateLimited: $("skipRateLimited").checked,
        respectPreferredSlot: $("respectPreferredSlot").checked,
      },
      sweep: {
        enabled: $("sweepEnabled").checked,
        pauseDuringImport: $("sweepPauseDuringImport").checked,
        intervalMinutes: Number($("sweepInterval").value),
        staleAfterMinutes: Number($("sweepStale").value),
      },
    };
    try {
      setPolicyBusy(true);
      const saved = await api("settings", next);
      applyPolicyToForm(saved);
      notice("策略已保存，下一次生图请求即按新策略调度。");
    } catch (err) {
      notice("保存失败：" + err.message, true);
    } finally {
      setPolicyBusy(false);
    }
  }

  function setPolicyBusy(next) {
    $("savePolicy").disabled = next;
    $("runSweep").disabled = next;
    $("savePolicy").textContent = next ? "保存中…" : "保存策略";
  }

  async function runSweepNow() {
    try {
      setPolicyBusy(true);
      $("sweepHint").textContent = "正在巡检全部账号额度…";
      const summary = await api("sweep/run", {});
      await loadPolicy();
      await loadLogs();
      notice(summary.aborted
        ? "巡检已中止（批量导入进行中或服务已停止）。"
        : `巡检完成：检查 ${summary.checked} 个，正常 ${summary.ok || 0}，` +
          `限流 ${summary.rateLimited || 0}，失败 ${summary.failed || 0}，跳过 ${summary.skipped || 0}。`);
    } catch (err) {
      notice("巡检失败：" + err.message, true);
      $("sweepHint").textContent = "";
    } finally {
      setPolicyBusy(false);
    }
  }

  // --- event log ---------------------------------------------------------
  function formatEventTime(iso) {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return "--:--:--";
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:` +
      `${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function describeEvent(event) {
    if (event.event === "quota_sweep" || event.event === "quota_sweep_done") {
      const bits = [];
      if (event.event === "quota_sweep_done") {
        bits.push(`巡检结束`);
        if (event.checked !== undefined) bits.push(`检查 ${event.checked}`);
        if (event.ok !== undefined) bits.push(`正常 ${event.ok}`);
        if (event.rateLimited !== undefined) bits.push(`限流 ${event.rateLimited}`);
        if (event.failed !== undefined) bits.push(`失败 ${event.failed}`);
        if (event.skipped !== undefined) bits.push(`跳过 ${event.skipped}`);
      } else {
        bits.push("巡检单个账号失败");
        if (event.reason) bits.push(event.reason);
      }
      return { level: event.ok === false ? "fail" : "ok", text: bits.join(" · ") };
    }
    const bits = [];
    if (event.ok === true) bits.push("成功");
    else if (event.rateLimited === true) bits.push("额度耗尽");
    else if (event.status) bits.push("失败");
    else bits.push(event.ok === false ? "失败" : "—");
    if (event.status) bits.push(`HTTP ${event.status}`);
    if (event.retryAfter) {
      const minutes = Math.round(Number(event.retryAfter) / 60);
      bits.push(`冷却 ${minutes >= 60 ? Math.round(minutes / 60) + " 小时" : minutes + " 分钟"}`);
    }
    if (event.code) bits.push(event.code);
    if (event.tried !== undefined) bits.push(`候选 ${event.tried} 个`);
    const level = event.ok === true ? "ok" : (event.rateLimited === true ? "warn" : "fail");
    return { level, text: bits.join(" · ") };
  }

  function renderLogs(events) {
    const host = $("logView");
    const onlyFailures = $("logOnlyFailures").checked;
    const rows = (events || []).filter((event) =>
      !onlyFailures || event.ok === false || event.rateLimited === true || event.event === "quota_sweep");
    if (!rows.length) {
      host.replaceChildren(el("div", "log-empty",
        onlyFailures ? "没有失败记录 —— 账号一直都能正常出图。" : "还没有日志；发生一次生图或巡检后就会出现。"));
      return;
    }
    host.replaceChildren(...rows.slice().reverse().map((event) => {
      const info = describeEvent(event);
      const row = el("div", "log-row");
      const slot = event.slot ? ` ${event.slot}` : "";
      const kind = event.event === "image_call"
        ? (event.via === "chat" ? "聊天生图" : "生图")
        : "巡检";
      row.append(
        el("span", "log-time", formatEventTime(event.t)),
        el("span", "log-slot", kind + slot),
        el("span", "log-" + info.level, info.text),
      );
      return row;
    }));
  }

  async function loadLogs() {
    try {
      const limit = $("logLimit").value || "100";
      const data = await api("logs?limit=" + encodeURIComponent(limit));
      renderLogs(data.events);
    } catch (err) {
      $("logView").replaceChildren(el("div", "log-empty", "无法读取日志：" + err.message));
    }
  }

  function setup() {
    // Always shown INSIDE Magpie's plugin frame. Choosing a file loads its
    // contents directly into #pasteAccounts so errors can be edited in place.
    document.querySelectorAll(".tab").forEach((button) =>
      button.addEventListener("click", () => tab(button.dataset.tab)));
    $("goImport").addEventListener("click", () => {
      tab("import");
      $("pasteAccounts").focus();
    });
    $("checkPaste").addEventListener("click", async () => {
      if (busy) return;
      await previewText($("pasteAccounts").value, "文本框内容");
    });
    $("clearPaste").addEventListener("click", () => {
      if (busy) return;
      $("pasteAccounts").value = "";
      preview = null;
      previewSource = "";
      jobStates.clear();
      hidden("previewBox", true);
      $("fileName").textContent = "文件内容会直接填入下方文本框；若某行格式不对可直接改好后再导入";
      updateLineCounter();
      setBusy(false);
      notice("已清空输入框");
    });
    $("pasteAccounts").addEventListener("input", () => {
      if (!$("pasteAccounts").value.trim()) {
        preview = null;
        previewSource = "";
        hidden("previewBox", true);
      }
      updateLineCounter();
      setBusy(busy);
    });
    $("skipInvalid").addEventListener("change", () => setBusy(busy));
    $("proxyInput").addEventListener("input", () => {
      const val = $("proxyInput").value;
      $("poolProxyInput").value = val;
      if ($("statsProxyInput")) $("statsProxyInput").value = val;
    });
    $("poolProxyInput").addEventListener("input", () => {
      const val = $("poolProxyInput").value;
      $("proxyInput").value = val;
      if ($("statsProxyInput")) $("statsProxyInput").value = val;
    });
    $("statsProxyInput")?.addEventListener("input", () => {
      const val = $("statsProxyInput").value;
      $("proxyInput").value = val;
      $("poolProxyInput").value = val;
    });
    $("selectFile").addEventListener("click", (event) => {
      event.stopPropagation(); $("fileInput").click();
    });
    $("dropzone").addEventListener("click", (event) => {
      if (!busy && event.target !== $("selectFile")) $("fileInput").click();
    });
    $("dropzone").addEventListener("keydown", (event) => {
      if (!busy && ["Enter", " "].includes(event.key)) { event.preventDefault(); $("fileInput").click(); }
    });
    $("fileInput").addEventListener("change", (event) => {
      loadText(event.target.files?.[0]);
      event.target.value = "";
    });
    $("dropzone").addEventListener("dragover", (event) => {
      event.preventDefault(); $("dropzone").classList.add("dragging");
    });
    $("dropzone").addEventListener("dragleave", () => $("dropzone").classList.remove("dragging"));
    $("dropzone").addEventListener("drop", (event) => {
      event.preventDefault(); $("dropzone").classList.remove("dragging");
      loadText(event.dataTransfer?.files?.[0]);
    });
    $("consent").addEventListener("change", () => setBusy(busy));
    $("startButton").addEventListener("click", begin);
    $("cancelButton").addEventListener("click", cancel);
    $("againButton").addEventListener("click", () => {
      stopPolling(); preview = null; previewSource = ""; jobStates.clear();
      hidden("previewBox", true); hidden("progressBox", true);
      $("fileName").textContent = "文件内容会直接填入下方文本框；若某行格式不对可直接改好后再导入";
      $("pasteAccounts").value = "";
      updateLineCounter();
      $("cancelButton").textContent = "停止导入"; $("cancelButton").disabled = false;
      setBusy(false);
      $("pasteAccounts").focus();
      notice("文本框已清空，可以继续批量追加下一批账号到同一个号池");
    });
    $("refreshAccounts").addEventListener("click", loadPool);
    $("refreshAllPool").addEventListener("click", () => refreshAccounts({ all: true }));
    $("syncProviders")?.addEventListener("click", syncProvidersNow);
    $("refreshStatsQuota")?.addEventListener("click", () => refreshAccounts({ all: true, quotaOnly: true }));
    $("reloadStats")?.addEventListener("click", loadStats);
    $("savePolicy")?.addEventListener("click", savePolicy);
    $("runSweep")?.addEventListener("click", runSweepNow);
    $("reloadLogs")?.addEventListener("click", loadLogs);
    $("logOnlyFailures")?.addEventListener("change", loadLogs);
    $("logLimit")?.addEventListener("change", loadLogs);

    // --- web OAuth sign-in -------------------------------------------------
    let oauthPollTimer = null;
    let lastDoneOAuthId = "";
    function stopOAuthPoll() {
      if (oauthPollTimer) { clearInterval(oauthPollTimer); oauthPollTimer = null; }
    }
    function showOAuthResult(kind, text, showPoolBtn = false) {
      const box = $("oauthResult");
      if (!box) return;
      box.className = "oauth-result " + (kind === "ok" ? "ok" : "fail");
      if ($("oauthResultText")) $("oauthResultText").textContent = text;
      hidden("oauthResult", false);
      hidden("oauthViewPool", !showPoolBtn);
    }
    function renderOAuthState(st) {
      if (!st || st.state === "idle" || st.state === "canceled") {
        stopOAuthPoll();
        hidden("oauthBox", true);
        hidden("oauthResult", true);
        hidden("oauthWaitingArea", false);
        if ($("oauthStart")) { $("oauthStart").disabled = false; $("oauthStart").textContent = "生成授权链接"; }
        return;
      }
      hidden("oauthBox", false);
      if (st.url && $("oauthUrlInput")) $("oauthUrlInput").value = st.url;
      const statusEl = $("oauthStatus");
      if (st.state === "waiting") {
        hidden("oauthWaitingArea", false);
        hidden("oauthResult", true);
        if ($("oauthStart")) { $("oauthStart").disabled = false; $("oauthStart").textContent = "重新生成链接"; }
        if (statusEl) {
          statusEl.textContent = st.callbackListening
            ? "等待浏览器完成授权（本地回调 127.0.0.1:1455 已就绪；也可以复制链接到任意浏览器登录）…"
            : "提示：1455 端口被占用或保留。请打开或复制上方链接在浏览器登录后，将跳转后的完整地址粘贴到下方提交。";
        }
      } else if (st.state === "exchanging") {
        hidden("oauthWaitingArea", false);
        hidden("oauthResult", true);
        if (statusEl) statusEl.textContent = "已收到授权回调，正在换取令牌、检测剩余生图额度并入池…";
      } else if (st.state === "done") {
        stopOAuthPoll();
        hidden("oauthWaitingArea", true);
        if ($("oauthStart")) { $("oauthStart").disabled = false; $("oauthStart").textContent = "继续授权下一个号"; }
        if ($("oauthCallbackInput")) $("oauthCallbackInput").value = "";
        const planSeg = st.planType ? ` · ${String(st.planType).toUpperCase()}` : "";
        const quotaSeg = typeof st.imageQuota === "number"
          ? ` · 剩余生图额度 ${st.imageQuota}`
          : (st.quotaChecked ? " · 额度已同步" : "");
        const msg = `✓ 网页授权成功：${st.accountLabel || "新账号"}${planSeg}${quotaSeg}，已入池并同步到 Providers`;
        showOAuthResult("ok", msg, true);
        if (st.id !== lastDoneOAuthId) {
          lastDoneOAuthId = st.id || "done";
          notice(msg);
          void loadPool();
        }
      } else if (st.state === "failed") {
        stopOAuthPoll();
        hidden("oauthWaitingArea", false);
        if ($("oauthStart")) { $("oauthStart").disabled = false; $("oauthStart").textContent = "重新生成链接"; }
        const msg = "授权失败：" + (st.error || "请重新生成授权链接重试");
        if (statusEl) statusEl.textContent = msg;
        showOAuthResult("fail", msg, false);
        notice("网页" + msg, true);
      }
    }
    async function pollOAuthStatus() {
      try {
        const st = await api("oauth/status");
        renderOAuthState(st);
      } catch {}
    }
    async function startWebOAuth() {
      const btn = $("oauthStart");
      if (btn) { btn.disabled = true; btn.textContent = "正在生成…"; }
      hidden("oauthResult", true);
      try {
        const proxy = ($("proxyInput")?.value || $("poolProxyInput")?.value || "").trim();
        const st = await api("oauth/start", { proxy });
        renderOAuthState(st);
        stopOAuthPoll();
        oauthPollTimer = setInterval(() => { void pollOAuthStatus(); }, 1200);
        notice("已生成网页授权链接：可点击「打开网页授权」或「复制链接」到浏览器登录");
      } catch (err) {
        if (btn) { btn.disabled = false; btn.textContent = "生成授权链接"; }
        showOAuthResult("fail", "无法生成授权链接：" + err.message, false);
        notice("无法生成授权链接：" + err.message, true);
      }
    }
    $("oauthStart")?.addEventListener("click", startWebOAuth);
    $("oauthViewPool")?.addEventListener("click", () => {
      tab("pool");
    });
    $("goOAuth")?.addEventListener("click", () => {
      tab("import");
      $("oauthCard")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      void startWebOAuth();
    });
    $("oauthOpen")?.addEventListener("click", async () => {
      try {
        await api("oauth/open", {});
        notice("已在系统浏览器中打开授权页面");
      } catch (err) {
        const url = $("oauthUrlInput")?.value || "";
        if (url) window.open(url, "_blank", "noopener,noreferrer");
        notice("请在新打开的页面授权，或点「复制链接」手动打开：" + err.message, true);
      }
    });
    $("oauthCopy")?.addEventListener("click", async () => {
      const url = $("oauthUrlInput")?.value || "";
      if (!url) return;
      try {
        await navigator.clipboard.writeText(url);
        notice("授权链接已复制到剪贴板，可粘贴到任意浏览器或无痕窗口完成登录");
      } catch {
        $("oauthUrlInput").focus();
        $("oauthUrlInput").select();
        document.execCommand?.("copy");
        notice("已选中授权链接，请按 Ctrl+C 复制到浏览器打开");
      }
    });
    $("oauthSubmitCallback")?.addEventListener("click", async () => {
      const raw = ($("oauthCallbackInput")?.value || "").trim();
      if (!raw) {
        showOAuthResult("fail", "请先粘贴浏览器跳转后的回调链接或授权码", false);
        return;
      }
      const btn = $("oauthSubmitCallback");
      if (btn) { btn.disabled = true; btn.textContent = "提交中…"; }
      hidden("oauthResult", true);
      if ($("oauthStatus")) $("oauthStatus").textContent = "正在提交回调、换取令牌并检测剩余生图额度…";
      try {
        const res = await api("oauth/callback", { callbackUrl: raw });
        renderOAuthState(res);
      } catch (err) {
        showOAuthResult("fail", "回调提交失败：" + err.message, false);
        notice("回调提交失败：" + err.message, true);
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = "提交回调"; }
      }
    });
    $("oauthCancel")?.addEventListener("click", async () => {
      stopOAuthPoll();
      try { await api("oauth/cancel", {}); } catch {}
      renderOAuthState({ state: "canceled" });
      notice("已取消网页授权");
    });
    $("copyLogs")?.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText($("logView").innerText);
        notice("日志已复制到剪贴板。");
      } catch {
        notice("复制失败；请手动选中日志文本。", true);
      }
    });
    function refreshOnReturn() {
      loadPendingDraft();
      if (oauthPollTimer) void pollOAuthStatus();
      if (!busy && !poolBusy && Date.now() - lastPoolRefreshAt > 2500) {
        void loadPool();
      }
    }
    window.addEventListener("focus", refreshOnReturn);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) refreshOnReturn();
    });
    window.addEventListener("message", (ev) => {
      if (ev.data?.magpie !== 1) return;
      if (ev.data?.event === "visibility" && ev.data?.data?.visible === true) {
        refreshOnReturn();
        return;
      }
      if (ev.data?.event === "action") {
        const id = ev.data?.data?.id;
        if (id === "manage-pool") tab("pool");
        else if (id === "stats") tab("stats");
        else if (id === "batch-import") {
          tab("import");
          loadPendingDraft();
          $("pasteAccounts").focus();
        }
      }
    });
    buildAccountControls("poolControls", "pool");
    buildAccountControls("statsControls", "stats");
    document.querySelectorAll("#statsCards .stat-card").forEach((card) => {
      const activate = () => {
        accountView.filter = card.dataset.statFilter || "all";
        accountView.sort = card.dataset.statSort || "default";
        accountView.page = 1;
        syncAccountControls();
        renderAccountLists();
        $("statsControls")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      };
      card.addEventListener("click", activate);
      card.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          activate();
        }
      });
    });
    syncAccountControls();
    if (location.hash === "#action=manage-pool") tab("pool");
    else if (location.hash === "#action=stats") tab("stats");
    else if (location.hash === "#action=batch-import") $("pasteAccounts").focus();
    updateLineCounter();
    setBusy(false);
    loadPendingDraft();
    loadPool();
    status();
  }
  setup();
})();
