const PAGE_SIZE = 30;

const state = {
  settings: {
    groups: [],
    gmgn_overlay: false,
    float_panel: false,
    blocked_groups: [],
    blocked_users: [],
    user_remarks: {},
    group_remarks: {},
    starred_users: [],
    group_users: {},
    ca_only: false,
    gmgn_ca_only: false,
    float_ca_only: false,
    all_feed_groups: [],
    ca_feed_groups: [],
    ca_board: true,
  },
  runtime: { upstream: "idle", detail: "正在读取状态" },
  messages: [],
  directory: [],
  directoryQuery: "",
  query: "",
  hasMore: false,
  oldest: 0,
  oldestReceived: 0,
  loadingMore: false,
  feeds: {
    all: emptyFeedCache(),
    ca: emptyFeedCache(),
  },
  board: [],
  boardStats: {},
  userProfile: null,
  userCalls: [],
  userSort: "latest",
  userRange: "all",
  userWin: "all",
  boardRange: "all",
  boardLimit: 100,
  userRefresh: null,
  tokens: [],
  tokenSince: 0,
  tokenRange: "today",
  tokenSort: "maxX",
  tokenLimit: 100,
};

function emptyFeedCache() {
  return { messages: [], hasMore: false, oldest: 0, oldestReceived: 0, loaded: false, loading: false };
}

function feedKey(caOnly = Boolean(state.settings.ca_only)) {
  return caOnly ? "ca" : "all";
}

function activeCache() {
  return state.feeds[feedKey()];
}

function syncViewFromCache() {
  const cache = activeCache();
  state.messages = cache.messages;
  state.hasMore = cache.hasMore;
  state.oldest = cache.oldest;
  state.oldestReceived = cache.oldestReceived;
  state.loadingMore = cache.loading;
}

const feed = document.querySelector("#feed");
const more = document.querySelector("#more");
const blockedBox = document.querySelector("#blocked");
const directory = document.querySelector("#directory");
const directorySearch = document.querySelector(".directory-search");
const directoryQuery = document.querySelector("#directory-query");
const notice = document.querySelector("#notice");
const runtime = document.querySelector("#runtime");
const gmgn = document.querySelector("#gmgn");
const floatPanel = document.querySelector("#float-panel");
const query = document.querySelector("#query");
const modeAll = document.querySelector("#mode-all");
const modeCa = document.querySelector("#mode-ca");

function setNotice(text) {
  notice.textContent = text || "";
}

function watchedGroupName(groupId, fallback) {
  const watched = (state.settings.groups || []).find((item) => item.id === groupId);
  if (watched && watched.name && !String(watched.name).endsWith("@chatroom")) return watched.name;
  if (fallback && !String(fallback).endsWith("@chatroom")) return fallback;
  const fromMsg = state.messages.find((item) => item.conversationId === groupId);
  const fromName = fromMsg && fromMsg.conversationName;
  if (fromName && !String(fromName).endsWith("@chatroom")) return fromName;
  return "未命名群";
}

function groupLabel(groupId, fallback) {
  if (!groupId) return "全部群";
  const remark = (state.settings.group_remarks || {})[groupId];
  if (remark) return remark;
  return watchedGroupName(groupId, fallback);
}

function present(card) {
  const userRemarks = state.settings.user_remarks || {};
  const groupRemarks = state.settings.group_remarks || {};
  const starred = new Set(state.settings.starred_users || []);
  const remarkName = userRemarks[card.senderUsername] || "";
  const remarkGroup = groupRemarks[card.conversationId] || "";
  const originalName = card.senderName || "群成员";
  const originalGroup = watchedGroupName(card.conversationId, card.conversationName);
  return {
    ...card,
    displayName: remarkName || originalName,
    displayGroup: remarkGroup || originalGroup,
    nameRemarked: Boolean(remarkName),
    groupRemarked: Boolean(remarkGroup),
    originalName: remarkName && remarkName !== originalName ? originalName : "",
    originalGroup: remarkGroup && remarkGroup !== originalGroup ? originalGroup : "",
    starred: starred.has(card.senderUsername),
    starColor: (state.settings.star_colors || {})[card.senderUsername] || "amber",
    avatarUrl: card.senderUsername
      ? `/api/avatar?username=${encodeURIComponent(card.senderUsername)}`
      : "",
    quoteUsername: card.quoteUsername || "",
    quoteAvatarUrl: card.quoteUsername
      ? `/api/avatar?username=${encodeURIComponent(card.quoteUsername)}`
      : card.quoteAvatarUrl || "",
  };
}

function visibleMessages() {
  const needle = state.query.trim().toLowerCase();
  const caOnly = Boolean(state.settings.ca_only);
  return state.messages.filter((card) => {
    if (!window.WechatFeed.cardInFeed(card, state.settings, caOnly)) return false;
    if (!needle) return true;
    const shown = present(card);
    const blob = [shown.displayName, shown.displayGroup, card.text, card.quoteText, ...(card.addresses || [])]
      .join("\n")
      .toLowerCase();
    return blob.includes(needle);
  });
}

function renderRuntime() {
  const status = state.runtime.upstream || "idle";
  const detail = state.runtime.detail || status;
  runtime.className = `runtime ${status === "live" ? "live" : status === "error" ? "error" : ""}`;
  // 正常时只显示短状态，完整说明放悬停提示；异常时直接显示原因
  runtime.textContent = status === "live" ? "实时连接中" : detail;
  runtime.title = detail;
}

function renderMode() {
  modeAll.classList.toggle("active", !state.settings.ca_only);
  modeCa.classList.toggle("active", Boolean(state.settings.ca_only));
}

function surfaceCaKey(surface) {
  if (surface === "gmgn") return "gmgn_ca_only";
  if (surface === "float") return "float_ca_only";
  return "ca_only";
}

function renderSurfaceModes() {
  for (const root of document.querySelectorAll(".surface-mode")) {
    const key = surfaceCaKey(root.dataset.surface);
    const caOnly = Boolean(state.settings[key]);
    for (const button of root.querySelectorAll("[data-mode]")) {
      button.classList.toggle("on", button.dataset.mode === (caOnly ? "ca" : "all"));
    }
  }
}

const expandedGroups = new Set();
const memberCache = new Map();
const memberQuery = new Map();
let groupUsersTimer = 0;
let groupUsersDirty = false;

async function ensureMembers(groupId) {
  const cached = memberCache.get(groupId);
  if (cached && Date.now() - cached.at < 15000) return cached.members;
  const payload = await readJson(await fetch(`/api/groups/${encodeURIComponent(groupId)}/members`));
  const members = payload.members || [];
  memberCache.set(groupId, { at: Date.now(), members });
  return members;
}

function setListenUsers(groupId, users) {
  const map = { ...(state.settings.group_users || {}) };
  if (users === null) delete map[groupId];
  else map[groupId] = users;
  state.settings.group_users = map;
  groupUsersDirty = true;
  renderGroups();
  renderFeed();
  clearTimeout(groupUsersTimer);
  groupUsersTimer = setTimeout(() => {
    flushGroupUsers().catch((error) => setNotice(error.message));
  }, 280);
}

async function flushGroupUsers() {
  const map = { ...(state.settings.group_users || {}) };
  await saveSettings({ group_users: map }, { skipFeed: true });
  groupUsersDirty = false;
  state.feeds.all = emptyFeedCache();
  state.feeds.ca = emptyFeedCache();
  await loadFeed({ reset: true });
  loadFeed({ reset: true, caOnly: !state.settings.ca_only }).catch(() => {});
}

function memberHaystack(member) {
  const remark = (state.settings.user_remarks || {})[member.id] || "";
  return [member.name, member.id, member.roomNick, member.remark, member.nick, remark]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function renderMemberPanel(panel, groupId, members) {
  panel.replaceChildren();
  if (window.WechatFeed.isOpenId(groupId)) {
    const tip = document.createElement("p");
    tip.className = "hint";
    tip.textContent = "开放接口的群拿不到完整成员表，这里列的是推送过消息的人。";
    panel.append(tip);
  }
  const users = window.WechatFeed.groupListenUsers(state.settings, groupId);
  const partial = users !== null;
  const mode = document.createElement("div");
  mode.className = "listen-mode";
  const allBtn = document.createElement("button");
  allBtn.type = "button";
  allBtn.textContent = "监听全员";
  allBtn.classList.toggle("on", !partial);
  const partBtn = document.createElement("button");
  partBtn.type = "button";
  partBtn.textContent = "只听部分";
  partBtn.classList.toggle("on", partial);
  allBtn.addEventListener("click", () => {
    setListenUsers(groupId, null);
  });
  partBtn.addEventListener("click", () => {
    setListenUsers(groupId, users || []);
  });
  mode.append(allBtn, partBtn);
  panel.append(mode);
  if (partial && !users.length) {
    const hint = document.createElement("p");
    hint.className = "hint";
    hint.textContent = "勾选要听的人。现在这个群不会显示任何人。";
    panel.append(hint);
  }
  const filter = document.createElement("input");
  filter.type = "search";
  filter.className = "member-filter";
  filter.placeholder = "筛选成员";
  filter.value = memberQuery.get(groupId) || "";
  const list = document.createElement("div");
  list.className = "member-list";
  const starred = new Set(state.settings.starred_users || []);
  const muted = new Set(state.settings.blocked_users || []);
  const listenSet = new Set(users || []);
  const needle = filter.value.trim().toLowerCase();
  const rank = (id) => (muted.has(id) ? 2 : starred.has(id) ? 0 : 1);
  const sorted = members.slice().sort((a, b) => {
    const diff = rank(a.id) - rank(b.id);
    if (diff) return diff;
    return String(a.name || a.id).localeCompare(String(b.name || b.id), "zh");
  });
  for (const member of sorted) {
    const row = document.createElement("div");
    row.className = "member-row";
    row.dataset.id = member.id;
    row.dataset.hay = memberHaystack(member);
    const hit = (row.dataset.hay || "").includes(needle);
    row.hidden = Boolean(needle) && !hit;
    if (partial) {
      const check = document.createElement("input");
      check.type = "checkbox";
      check.checked = listenSet.has(member.id);
      check.addEventListener("change", () => {
        const latest = window.WechatFeed.groupListenUsers(state.settings, groupId) || [];
        const next = new Set(latest);
        if (check.checked) next.add(member.id);
        else next.delete(member.id);
        setListenUsers(groupId, Array.from(next));
      });
      row.append(check);
    }
    const img = document.createElement("img");
    img.src = `/api/avatar?username=${encodeURIComponent(member.id)}`;
    img.alt = "";
    img.addEventListener("error", () => img.remove());
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = member.name || member.id;
    name.title = member.id;
    const star = document.createElement("button");
    star.type = "button";
    star.className = `member-star${starred.has(member.id) ? " on" : ""}`;
    star.textContent = starred.has(member.id) ? "★" : "☆";
    star.title = starred.has(member.id) ? "改星标颜色或取消" : "星标这个人";
    star.addEventListener("click", () => {
      toggleStar(member.id, star).catch((error) => setNotice(error.message));
    });
    const mute = document.createElement("button");
    mute.type = "button";
    mute.className = `member-mute${muted.has(member.id) ? " on" : ""}`;
    mute.textContent = muted.has(member.id) ? "已屏蔽" : "屏蔽";
    mute.title = muted.has(member.id) ? "恢复这个人的发言" : "不看这个人的发言";
    mute.addEventListener("click", () => {
      toggleMuteUser(member.id).catch((error) => setNotice(error.message));
    });
    if (muted.has(member.id)) row.classList.add("is-blocked");
    row.append(img, name, star, mute);
    list.append(row);
  }
  if (!members.length) {
    const empty = document.createElement("p");
    empty.className = "hint";
    empty.textContent = "这个群暂时读不到成员。";
    list.append(empty);
  }
  filter.addEventListener("input", () => {
    memberQuery.set(groupId, filter.value);
    const text = filter.value.trim().toLowerCase();
    for (const row of list.querySelectorAll(".member-row")) {
      const hay = (row.dataset.hay || "").toLowerCase();
      const id = (row.dataset.id || "").toLowerCase();
      row.hidden = Boolean(text) && !hay.includes(text) && !id.includes(text);
    }
  });
  panel.append(filter, list);
}

/* ---------- 界面状态：折叠开关、群筛选词，存在本机 localStorage（群勾选本身仍存服务端设置） ---------- */
const UI_KEY = "wechat-feed.ui";
const ui = (() => {
  try {
    const saved = JSON.parse(localStorage.getItem(UI_KEY) || "{}");
    return saved && typeof saved === "object" ? saved : {};
  } catch (error) {
    return {};
  }
})();
ui.folds = ui.folds && typeof ui.folds === "object" ? ui.folds : {};
// 榜单上次选的范围和排序：不认识的值（旧版本 / 手改）按默认。
if (["all", "30d", "7d", "today"].includes(ui.boardRange)) state.boardRange = ui.boardRange;
if (["today", "3d", "week", "month"].includes(ui.tokenRange)) state.tokenRange = ui.tokenRange;
if (["maxX", "nowX", "latest"].includes(ui.tokenSort)) state.tokenSort = ui.tokenSort;

function rememberBoardChoice() {
  ui.boardRange = state.boardRange;
  ui.tokenRange = state.tokenRange;
  ui.tokenSort = state.tokenSort;
  saveUi();
}

function saveUi() {
  try {
    localStorage.setItem(UI_KEY, JSON.stringify(ui));
  } catch (error) {
    // 隐私模式 / 配额满：只是不记忆，不影响使用
  }
}

/** 首次打开时的默认折叠：通路设置默认收起；还没有监控群时群聊管理默认展开 */
function applyFolds() {
  for (const fold of document.querySelectorAll("details[data-fold]")) {
    const key = fold.dataset.fold;
    const saved = ui.folds[key];
    fold.open = typeof saved === "boolean"
      ? saved
      : key === "groups" && !(state.settings.groups || []).length;
    fold.addEventListener("toggle", () => {
      ui.folds[key] = fold.open;
      saveUi();
    });
  }
}

function feedGroupCounts(storedKey) {
  const monitored = window.WechatFeed.monitoredGroupIds(state.settings);
  const stored = state.settings[storedKey] || [];
  if (!stored.length) return { allOn: true, text: "全选" };
  const picked = window.WechatFeed.selectedFeedGroups(stored, monitored).filter((id) => monitored.includes(id));
  return { allOn: false, text: `${picked.length}/${monitored.length}` };
}

function renderFoldSummaries() {
  const groupsSum = document.querySelector("#groups-summary");
  if (groupsSum) {
    const total = (state.settings.groups || []).length;
    groupsSum.textContent = total
      ? `${total} 个监控群 · 全部消息 ${feedGroupCounts("all_feed_groups").text} · 只看 CA ${feedGroupCounts("ca_feed_groups").text}`
      : "还没有监控群，展开后添加";
  }
  const settingsSum = document.querySelector("#settings-summary");
  if (settingsSum) {
    const mode = (key) => (state.settings[key] ? "只看 CA" : "全部");
    const parts = [
      `gmgn 插入 ${state.settings.gmgn_overlay ? `开 · ${mode("gmgn_ca_only")}` : "关"}`,
      `网页浮窗 ${state.settings.float_panel ? `开 · ${mode("float_ca_only")}` : "关"}`,
      `GMGN Key ${state.settings.has_gmgn_key ? "已保存" : "未填"}`,
    ];
    settingsSum.textContent = parts.join(" ｜ ");
  }
}

/** 表头「全选」：勾上即全选（含以后新加的群）；已全选时不允许取消，改为逐个取消 */
function headCheck(storedKey, title) {
  const label = document.createElement("label");
  label.className = "group-head-check";
  const box = document.createElement("input");
  box.type = "checkbox";
  const { allOn, text } = feedGroupCounts(storedKey);
  box.checked = allOn;
  box.title = allOn ? "已全选，取消请逐个去掉" : "勾选 = 全选监控群";
  box.addEventListener("change", () => {
    if (!box.checked) {
      box.checked = true;
      return;
    }
    toggleFeedGroup(storedKey, "");
  });
  const name = document.createElement("span");
  name.textContent = title;
  const count = document.createElement("small");
  count.textContent = text;
  label.append(box, name, count);
  return label;
}

function groupSectionHead(section) {
  const row = document.createElement("div");
  row.className = "group-section";
  const chip = section.open
    ? window.WechatFeed.platformChip(section.items[0].id)
    : Object.assign(document.createElement("span"), { className: "wf-plat is-wechat", textContent: "微" });
  const title = document.createElement("strong");
  title.textContent = section.name;
  const count = document.createElement("small");
  count.textContent = `${section.items.length} 个群`;
  row.append(chip, title, count);
  return row;
}

function fillGroupTable(box) {
  if (!box) return;
  const top = box.scrollTop;
  const monitored = window.WechatFeed.monitoredGroupIds(state.settings);
  const pickedAll = new Set(window.WechatFeed.selectedFeedGroups(state.settings.all_feed_groups || [], monitored));
  const pickedCa = new Set(window.WechatFeed.selectedFeedGroups(state.settings.ca_feed_groups || [], monitored));
  const needle = String(ui.groupQuery || "").trim().toLowerCase();
  box.replaceChildren();

  const head = document.createElement("div");
  head.className = "group-row group-head";
  const headName = document.createElement("span");
  headName.className = "group-name";
  headName.textContent = "群";
  const tail = document.createElement("span");
  tail.className = "group-tail";
  head.append(headName, headCheck("all_feed_groups", "全部消息"), headCheck("ca_feed_groups", "只看 CA"), tail);
  box.append(head);

  const visible = (state.settings.groups || []).filter((item) => {
    if ((state.settings.blocked_groups || []).includes(item.id)) return false;
    const name = groupLabel(item.id, item.name);
    return !needle || `${name} ${item.name || ""} ${item.id}`.toLowerCase().includes(needle);
  });
  const sections = window.WechatFeed.groupSections(visible);
  // 只有微信群时不加分段标题，和以前一样；有开放接口的群才按来源分开。
  const titled = sections.some((section) => section.open);
  let shown = 0;
  for (const section of sections) {
    if (titled) box.append(groupSectionHead(section));
    for (const item of section.items) {
      const name = groupLabel(item.id, item.name);
      shown += 1;
      const wrap = document.createElement("div");
      wrap.className = "group-item";
      const row = document.createElement("div");
      row.className = "group-row";
      const label = document.createElement("span");
      label.className = "group-name";
      label.textContent = name;
      const chip = window.WechatFeed.platformChip(item.id);
      if (chip) label.prepend(chip);
      label.title = `${item.id} · 双击改备注`;
      label.addEventListener("dblclick", (event) => {
        event.preventDefault();
        remarkGroup(item.id, name);
      });
      const cell = (storedKey, picked, title) => {
        const holder = document.createElement("label");
        holder.className = "group-check";
        holder.title = title;
        const check = document.createElement("input");
        check.type = "checkbox";
        check.checked = picked.has(item.id);
        check.addEventListener("change", () => toggleFeedGroup(storedKey, item.id));
        holder.append(check);
        return holder;
      };
      const listen = window.WechatFeed.groupListenUsers(state.settings, item.id);
      const membersBtn = document.createElement("button");
      membersBtn.type = "button";
      membersBtn.className = "group-members";
      membersBtn.textContent = listen === null ? "成员" : `${listen.length}人`;
      membersBtn.title = listen === null ? "查看成员、星标、屏蔽、只听部分人" : "正在只听部分用户";
      membersBtn.addEventListener("click", () => {
        if (expandedGroups.has(item.id)) expandedGroups.delete(item.id);
        else expandedGroups.add(item.id);
        renderGroups();
      });
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "group-remove";
      remove.textContent = "移除";
      remove.title = "停止监控这个群";
      remove.addEventListener("click", () => {
        removeGroup(item.id).catch((error) => setNotice(error.message));
      });
      const actions = document.createElement("span");
      actions.className = "group-tail";
      actions.append(membersBtn, remove);
      row.classList.toggle("is-open", expandedGroups.has(item.id));
      row.append(
        label,
        cell("all_feed_groups", pickedAll, "在「全部消息」里显示这个群"),
        cell("ca_feed_groups", pickedCa, "在「只看 CA」里显示这个群"),
        actions,
      );
      wrap.append(row);
      if (expandedGroups.has(item.id)) {
        const panel = document.createElement("div");
        panel.className = "member-panel";
        const cached = memberCache.get(item.id);
        if (cached && Date.now() - cached.at < 15000) {
          renderMemberPanel(panel, item.id, cached.members);
        } else {
          panel.textContent = "正在读取成员…";
          ensureMembers(item.id)
            .then(() => renderGroups())
            .catch((error) => {
              panel.textContent = error.message;
            });
        }
        wrap.append(panel);
      }
      box.append(wrap);
    }
  }
  if (!shown) {
    const empty = document.createElement("p");
    empty.className = "notice group-empty";
    empty.textContent = (state.settings.groups || []).length
      ? "没有匹配的群，换个关键字再筛。"
      : "还没有监控群。点下方「读取本机群」勾选，或手动填群 ID 添加。";
    box.append(empty);
  }
  box.scrollTop = top;
}

function renderGroups() {
  fillGroupTable(document.querySelector("#groups"));
  renderFoldSummaries();
}

async function toggleFeedGroup(storedKey, groupId) {
  const monitored = window.WechatFeed.monitoredGroupIds(state.settings);
  const next = window.WechatFeed.nextFeedGroups(state.settings[storedKey] || [], groupId, monitored);
  try {
    await saveSettings({ [storedKey]: next }, { skipFeed: true });
    renderGroups();
    await reloadFeeds();
  } catch (error) {
    setNotice(error.message);
  }
}

function userLabel(userId) {
  const remark = (state.settings.user_remarks || {})[userId];
  if (remark) return remark;
  for (const card of state.messages) {
    if (card.senderUsername === userId) return card.senderName || userId;
  }
  for (const cached of memberCache.values()) {
    for (const member of cached.members || []) {
      if (member.id === userId) return member.name || userId;
    }
  }
  return userId;
}

function renderBlocked() {
  blockedBox.replaceChildren();
  for (const groupId of state.settings.blocked_groups || []) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = `恢复群 ${groupLabel(groupId, groupId)}`;
    button.addEventListener("click", () => unmuteGroup(groupId));
    blockedBox.append(button);
  }
  for (const userId of state.settings.blocked_users || []) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = `恢复 ${userLabel(userId)}`;
    button.addEventListener("click", () => unmuteUser(userId));
    blockedBox.append(button);
  }
}

function renderFeed() {
  const cards = visibleMessages();
  if (!cards.length) {
    feed.innerHTML = "";
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = state.messages.length
      ? "当前筛选下没有发言。可继续下拉加载更早的消息。"
      : "还没有群消息。微信数据服务连上后，新发言会出现在这里。";
    feed.append(empty);
    more.hidden = true;
    return;
  }
  // 增量更新：新消息/市值刷新只动对应的卡，其余节点保留，往下看历史时内容不会被顶走。
  const created = WechatFeed.syncList(
    feed,
    cards,
    (card) => card.id,
    (card, index) => WechatFeed.cardHtml(present(card), WechatFeed.stackMeta(cards, index)),
  );
  if (window.WechatFeed.tickFresh) window.WechatFeed.tickFresh(feed);
  more.hidden = !state.hasMore;
  more.textContent = state.loadingMore ? "正在加载…" : "加载更早的消息…";
  for (const node of created) {
    for (const img of node.querySelectorAll(".wf-token-logo[src], .wf-token-hero[src]")) {
      img.addEventListener("error", () => {
        if (img.classList.contains("wf-token-logo")) {
          const letter = document.createElement("span");
          letter.className = "wf-token-logo wf-token-fallback";
          const sym = img.closest(".wf-token")?.querySelector(".wf-token-title strong")?.textContent || "?";
          letter.textContent = String(sym).replace("$", "").slice(0, 1) || "?";
          img.replaceWith(letter);
          return;
        }
        img.remove();
      });
    }
  }
}

function renderDirectory() {
  const needle = state.directoryQuery.trim().toLowerCase();
  const rows = (state.directory || []).filter((group) => {
    if (!needle) return true;
    return `${group.name || ""} ${group.id}`.toLowerCase().includes(needle);
  });
  const watched = new Set((state.settings.groups || []).map((item) => item.id));
  directorySearch.hidden = !state.directory.length;
  directory.replaceChildren();
  for (const group of rows) {
    const label = document.createElement("label");
    if (watched.has(group.id)) label.className = "on";
    const check = document.createElement("input");
    check.type = "checkbox";
    check.checked = watched.has(group.id);
    const name = document.createElement("strong");
    name.textContent = groupLabel(group.id, group.name || "未命名群");
    const id = document.createElement("span");
    id.textContent = group.id;
    label.title = group.name && group.name !== name.textContent ? group.name : group.id;
    label.append(check, name, id);
    check.addEventListener("change", () => {
      const action = check.checked
        ? addGroup(group.id, group.name)
        : removeGroup(group.id);
      action.catch((error) => {
        check.checked = !check.checked;
        setNotice(error.message);
      });
    });
    directory.append(label);
  }
  if (!rows.length && state.directory.length) {
    const hint = document.createElement("p");
    hint.className = "notice";
    hint.textContent = "没有匹配的群，换个关键字再筛。";
    directory.append(hint);
  }
  renderOpenDirectory();
}

/** 开放接口推送过、还没加入监控的群。已监控的群出现在上面的表格里。 */
function renderOpenDirectory() {
  const box = document.querySelector("#open-directory");
  const list = document.querySelector("#open-directory-list");
  if (!box || !list) return;
  const watched = new Set((state.settings.groups || []).map((item) => item.id));
  const pending = (state.openChats || []).filter((chat) => !watched.has(chat.id));
  box.hidden = !pending.length;
  list.replaceChildren();
  for (const section of window.WechatFeed.groupSections(pending)) {
    for (const chat of section.items) {
      const label = document.createElement("label");
      const check = document.createElement("input");
      check.type = "checkbox";
      const name = document.createElement("strong");
      const chip = window.WechatFeed.platformChip(chat.id);
      if (chip) name.append(chip);
      name.append(document.createTextNode(groupLabel(chat.id, chat.name || "未命名群")));
      const meta = document.createElement("span");
      meta.textContent = `${chat.id} · ${chat.messages || 0} 条推送`;
      label.title = "勾选加入监控，已入库的历史消息和之后的推送都会显示在信息流里";
      label.append(check, name, meta);
      check.addEventListener("change", () => {
        if (!check.checked) return;
        addGroup(chat.id, chat.name).catch((error) => {
          check.checked = false;
          setNotice(error.message);
        });
      });
      list.append(label);
    }
  }
}

async function loadOpenChats() {
  try {
    const payload = await readJson(await fetch("/api/open-api"));
    state.openChats = payload.chats || [];
  } catch (error) {
    state.openChats = [];
  }
  renderOpenDirectory();
}

function mergeSettings(next) {
  const incoming = { ...(next || {}) };
  delete incoming.gmgn_api_key;
  if (groupUsersDirty) delete incoming.group_users;
  state.settings = { ...state.settings, ...incoming };
  if (window.WechatFeed) window.WechatFeed.setNumberFormat(state.settings.mcap_format);
}

function renderKey() {
  const keyInput = document.querySelector("#gmgn-key");
  const status = document.querySelector("#key-status");
  if (!keyInput) return;
  if (!keyInput.dataset.dirty) {
    keyInput.value = "";
    keyInput.placeholder = state.settings.has_gmgn_key
      ? "已保存。输入新 Key 可覆盖，留空再保存则清空"
      : "gmgn_ 开头的 Key，用于代币头像和税率";
  }
  if (status) status.textContent = state.settings.has_gmgn_key ? "本机已保存 Key" : "尚未填写";
}

function render() {
  gmgn.checked = Boolean(state.settings.gmgn_overlay);
  floatPanel.checked = Boolean(state.settings.float_panel);
  renderKey();
  renderRuntime();
  renderMode();
  renderSurfaceModes();
  renderGroups();
  renderBlocked();
  renderDirectory();
  renderFeed();
  renderBoard();
}

let boardTimer = 0;
function boardEnabled() {
  return state.settings.ca_board !== false;
}

function boardRoute() {
  const hash = (location.hash || "").replace(/^#/, "");
  if (hash === "board") return { view: "board" };
  if (hash === "board-ca") return { view: "tokens" };
  if (hash.startsWith("board/")) {
    try {
      return { view: "user", userId: decodeURIComponent(hash.slice(6)) };
    } catch (error) {
      return { view: "board" };
    }
  }
  return { view: "feed" };
}

function openBoard() {
  if (!boardEnabled()) {
    setNotice("排行榜已关闭");
    return;
  }
  location.hash = "board";
}

function openBoardUser(userId) {
  if (!userId) return;
  if (!boardEnabled()) {
    setNotice("排行榜已关闭");
    return;
  }
  // 从 CA 倍数榜点进来的，返回时回到 CA 倍数榜。
  const view = boardRoute().view;
  if (view !== "user") state.userBack = view === "tokens" ? "board-ca" : "board";
  location.hash = `board/${encodeURIComponent(userId)}`;
}

function closeBoard() {
  location.hash = boardRoute().view === "user" ? state.userBack || "board" : "";
}

function moneyText(value) {
  const parts = window.WechatFeed.formatUsd(value, window.WechatFeed.numberFormat());
  return parts && parts.text ? `${parts.text}${parts.unit || ""}` : "—";
}

function medalSvg(rank, size) {
  const n = Number(rank);
  if (n < 1 || n > 3) {
    return `<div class="ca-rank">${n || "—"}</div>`;
  }
  const tone = n === 1 ? "gold" : n === 2 ? "silver" : "bronze";
  const px = Number(size) || 32;
  const h = Math.round((px * 38) / 32);
  return `<svg class="ca-medal ${tone}" viewBox="0 0 32 38" width="${px}" height="${h}" aria-label="第${n}名">
    <path class="ribbon-l" d="M9.2 1.2h5.4l1.2 11.2H8.2z"/>
    <path class="ribbon-r" d="M17.4 1.2h5.4l1 11.2h-7.4z"/>
    <circle class="coin" cx="16" cy="23.2" r="12.4"/>
    <circle class="ring" cx="16" cy="23.2" r="9.4"/>
    <path class="star" d="M16 15.2l1.85 3.7 4.1.58-2.96 2.9.72 4.08L16 24.4l-3.71 2.06.72-4.08-2.96-2.9 4.1-.58z"/>
  </svg>`;
}

function rangeStart(range, nowSec) {
  const now = Number(nowSec);
  const stamp = Number.isFinite(now) ? now : Date.now() / 1000;
  if (range === "today") {
    const date = new Date(stamp * 1000);
    date.setHours(0, 0, 0, 0);
    return date.getTime() / 1000;
  }
  if (range === "7d") return stamp - 7 * 86400;
  if (range === "30d") return stamp - 30 * 86400;
  return 0;
}

function callStatus(item) {
  return item.status || (item.win ? "win" : "lose");
}

function filterUserCalls(calls, { range, win, nowSec } = {}) {
  const start = rangeStart(range || "all", nowSec);
  return (calls || []).filter((item) => {
    const at = Number(item.calledAt) || 0;
    if (start && at < start) return false;
    if (win && win !== "all" && callStatus(item) !== win) return false;
    return true;
  });
}

function sortUserCalls(calls, sort) {
  const rows = [...(calls || [])];
  const key = sort || "latest";
  rows.sort((a, b) => {
    if (key === "oldest") return (a.calledAt || 0) - (b.calledAt || 0);
    if (key === "maxX") return (b.maxX || 0) - (a.maxX || 0);
    if (key === "nowX") return (b.nowX || 0) - (a.nowX || 0);
    if (key === "mcap") return (b.callMcap || 0) - (a.callMcap || 0);
    return (b.calledAt || 0) - (a.calledAt || 0);
  });
  return rows;
}

function avatarBlock(userId, name, size) {
  const hue = window.WechatFeed.hue(userId || name);
  const px = size || 36;
  return `<div class="wf-avatar" style="width:${px}px;height:${px}px;background:hsl(${hue} 42% 48%)">
    <img src="/api/avatar?username=${encodeURIComponent(userId || "")}" alt="" />
  </div>`;
}

async function loadBoard() {
  if (!boardEnabled()) {
    state.board = [];
    state.boardStats = {};
    renderBoard();
    return;
  }
  try {
    const payload = await readJson(
      await fetch(`/api/ca-board?range=${encodeURIComponent(state.boardRange || "all")}`),
    );
    state.board = payload.board || [];
    state.boardStats = payload.stats || {};
  } catch (error) {
    state.board = [];
    state.boardStats = {};
  }
  const route = boardRoute();
  if (route.view === "user" && route.userId) {
    await loadUserCalls(route.userId);
  }
  if (route.view === "tokens") await loadTokens();
  renderBoard();
}

async function loadTokens() {
  try {
    const payload = await readJson(
      await fetch(`/api/ca-tokens?range=${encodeURIComponent(state.tokenRange || "today")}`),
    );
    state.tokens = payload.tokens || [];
    state.tokenSince = Number(payload.since) || 0;
  } catch (error) {
    state.tokens = [];
    state.tokenSince = 0;
  }
}

async function loadUserCalls(userId) {
  try {
    const payload = await readJson(await fetch(`/api/ca-board/user/${encodeURIComponent(userId)}`));
    state.userProfile = payload.user || null;
    state.userCalls = payload.calls || [];
  } catch (error) {
    state.userProfile = { userId, name: userId };
    state.userCalls = [];
  }
}

function scheduleBoard() {
  clearTimeout(boardTimer);
  boardTimer = setTimeout(() => {
    loadBoard().catch(() => {});
  }, 800);
}

function bindBrokenAvatars(root) {
  if (!root) return;
  // 代币头像失败要换成首字母，由 bindTokenLogos 处理，这里跳过。
  for (const img of root.querySelectorAll("img:not(.ca-tok-logo)")) {
    img.addEventListener("error", () => img.remove());
  }
}

function renderStrip() {
  const strip = document.querySelector("#ca-strip");
  const count = document.querySelector("#ca-strip-count");
  const top = document.querySelector("#ca-strip-top");
  const toggle = document.querySelector("#ca-board-on");
  if (!count || !top) return;
  const enabled = boardEnabled();
  if (strip) strip.classList.toggle("is-off", !enabled);
  if (toggle && toggle.checked !== enabled) toggle.checked = enabled;
  if (!enabled) {
    count.textContent = "已关闭，不刷 GMGN";
    top.innerHTML = "";
    return;
  }
  const rows = state.board || [];
  const stats = state.boardStats || {};
  const esc = window.WechatFeed.escapeText;
  if (!rows.length) {
    count.textContent = "还没有记录";
    top.innerHTML = "";
    return;
  }
  count.textContent = stats.users ? `${stats.users} 人 · ${stats.tokens || rows.length} 个 CA` : `${rows.length} 人`;
  top.innerHTML = rows
    .slice(0, 3)
    .map((row) => {
      const name = esc(row.name || row.userId);
      return `<button type="button" class="ca-chip" data-rank="${row.rank}" data-ca-user="${esc(row.userId)}">
        ${medalSvg(row.rank, 18)}
        ${avatarBlock(row.userId, row.name, 22)}
        <span>${name}</span>
        <em>${esc(row.winRateText)}</em>
      </button>`;
    })
    .join("");
  bindBrokenAvatars(top);
}

function personRow(row, starred) {
  const esc = window.WechatFeed.escapeText;
  const on = starred.has(row.userId);
  const name = esc(row.name || row.userId);
  return `<article class="ca-person" data-rank="${row.rank}" data-ca-user="${esc(row.userId)}">
    ${medalSvg(row.rank, 32)}
    ${avatarBlock(row.userId, row.name, 36)}
    <div class="ca-main">
      <div class="ca-who">
        <strong title="${name}">${name}</strong>
        <span>${row.calls} 次喊单</span>
      </div>
      <div class="ca-stats">
        <span class="ca-pill score" title="威尔逊下限 × 次数 × 平均倍数（待定单不计）"><span class="ca-k">得分</span><b>${esc(row.scoreText || "0")}</b></span>
        <span class="ca-pill win"><span class="ca-k">胜率</span><b>${esc(row.winRateText)}</b></span>
        <span class="ca-pill" title="单条最高倍按 20x 封顶后平均"><span class="ca-k">均倍</span><b>${esc(row.avgXText || "—")}</b></span>
        <span class="ca-pill max"><span class="ca-k">最高</span><b>${esc(row.maxXText || "—")}</b></span>
        <span class="ca-pill"><span class="ca-k">胜场</span><b>${row.wins}/${row.settled ?? row.calls}</b></span>
        ${row.pending ? `<span class="ca-pill" title="喊单不满 ${pendingHours()} 小时、还没到 1.5 倍，暂不计入胜率"><span class="ca-k">待定</span><b>${row.pending}</b></span>` : ""}
      </div>
    </div>
    <button type="button" class="ca-star${on ? " on" : ""}" data-board-star="${esc(row.userId)}">${on ? "已星标" : "星标"}</button>
  </article>`;
}

function pendingHours() {
  return Number(state.boardStats && state.boardStats.pendingHours) || 6;
}

const RANGE_TEXT = { all: "全部", today: "今天", "7d": "近 7 天", "30d": "近 30 天" };

function refreshBar(userId, calls) {
  const esc = window.WechatFeed.escapeText;
  const job = state.userRefresh;
  const mine = job && job.userId === userId;
  const busy = Boolean(job && job.running);
  const pending = new Set(calls.filter((c) => callStatus(c) === "pending").map((c) => `${c.chain}|${c.address}`)).size;
  const range = state.userRange || "all";
  const start = rangeStart(range);
  const inRange = new Set(calls.filter((c) => !start || (Number(c.calledAt) || 0) >= start).map((c) => `${c.chain}|${c.address}`)).size;
  let status = "";
  if (mine && job.running) {
    const left = Math.max(0, job.total - job.done);
    // 按已刷完的实际速度估算；还没刷完第一个时按每个约 3 秒。
    const per = job.done && job.startedAt ? (Date.now() / 1000 - job.startedAt) / job.done : 3;
    status = `正在刷新 ${job.done}/${job.total}${left ? ` · 约 ${Math.ceil(left * per)} 秒` : ""}`;
  } else if (mine && job.finishedAt) {
    status = `${job.timedOut ? `已到 ${Math.round((job.timeoutSec || 600) / 60)} 分钟上限，刷了 ${job.done}/${job.total} 个` : `刷新完成：${job.total} 个币`}，${job.updated} 个有变化${job.failed ? `，${job.failed} 个没取到 K 线` : ""}`;
  } else if (busy) {
    status = "另一个用户的刷新还在跑";
  }
  if (job && job.error) status = job.error;
  const pct = mine && job.total ? Math.round((job.done / job.total) * 100) : 0;
  return `<div class="ca-refresh" role="group" aria-label="立即刷新">
    <button type="button" data-user-refresh="pending" ${busy || !pending ? "disabled" : ""} title="只刷待定的单：不满 ${pendingHours()} 小时、还没到 1.5 倍">刷新待定（${pending}）</button>
    <button type="button" data-user-refresh="range" ${busy || !inRange ? "disabled" : ""} title="刷新当前日期筛选内喊过的全部币">刷新${esc(RANGE_TEXT[range] || range)}（${inRange}）</button>
    <span class="ca-refresh-status" role="status" aria-live="polite">${esc(status)}</span>
    ${mine && job.running ? `<span class="ca-refresh-bar" aria-hidden="true"><i style="width:${pct}%"></i></span>` : ""}
  </div>`;
}

let refreshTimer = 0;

async function pollRefresh(userId) {
  clearTimeout(refreshTimer);
  try {
    const job = await readJson(await fetch("/api/ca-board/refresh", { cache: "no-store" }));
    state.userRefresh = job;
    const route = boardRoute();
    if (job.running) {
      if (route.view === "user" && route.userId === userId) {
        // 跑的过程中顺手拉一次详情，已刷完的币先更新。
        if (job.done && job.done % 5 === 0) await loadUserCalls(userId);
        renderUserPage(userId);
      }
      refreshTimer = setTimeout(() => pollRefresh(userId), 1500);
      return;
    }
    if (route.view === "user" && route.userId === userId) {
      await loadUserCalls(userId);
      renderUserPage(userId);
    }
    scheduleBoard();
  } catch (error) {
    state.userRefresh = { error: `刷新状态读取失败：${error.message}` };
    renderBoard();
  }
}

async function startRefresh(userId, scope) {
  try {
    const job = await readJson(
      await fetch(`/api/ca-board/user/${encodeURIComponent(userId)}/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope, range: state.userRange || "all" }),
      }),
    );
    state.userRefresh = job;
    if (job.capped) setNotice(`符合条件的有 ${job.matched} 个币，这次先刷最近的 ${job.total} 个`);
    renderUserPage(userId);
    pollRefresh(userId);
  } catch (error) {
    state.userRefresh = { error: error.message };
    renderUserPage(userId);
  }
}

function renderUserPage(userId) {
  const title = document.querySelector("#ca-page-title");
  const sub = document.querySelector("#ca-page-sub");
  const box = document.querySelector("#ca-page-body");
  const esc = window.WechatFeed.escapeText;
  const user = state.userProfile || { userId, name: userId };
  const all = state.userCalls || [];
  const filtered = filterUserCalls(all, {
    range: state.userRange,
    win: state.userWin,
  });
  const calls = sortUserCalls(filtered, state.userSort);
  const starred = new Set(state.settings.starred_users || []);
  const on = starred.has(user.userId);
  const name = esc(user.name || user.userId);
  const sortOn = (key) => (state.userSort === key ? " on" : "");
  const rangeOn = (key) => (state.userRange === key ? " on" : "");
  const winOn = (key) => (state.userWin === key ? " on" : "");
  title.textContent = name;
  sub.innerHTML = `<span class="ca-sub-item"><em>喊单</em><b>${user.calls || all.length}</b></span>
    <span class="ca-sub-item win"><em>胜率</em><b>${esc(user.winRateText || "0%")}</b></span>
    <span class="ca-sub-item"><em>得分</em><b>${esc(user.scoreText || "0")}</b></span>`;
  const head = `<div class="ca-userhead">
    ${avatarBlock(user.userId, user.name, 48)}
    <div class="ca-who">
      <strong>${name}</strong>
      <div class="ca-stats">
        <span class="ca-pill"><span class="ca-k">均倍</span><b>${esc(user.avgXText || "—")}</b></span>
        <span class="ca-pill max"><span class="ca-k">最高</span><b>${esc(user.maxXText || "—")}</b></span>
      </div>
    </div>
    <span class="ca-pill score" title="威尔逊下限 × 次数 × 平均倍数"><span class="ca-k">得分</span><b>${esc(user.scoreText || "0")}</b></span>
    <button type="button" class="ca-star${on ? " on" : ""}" data-board-star="${esc(user.userId)}">${on ? "已星标" : "星标"}</button>
  </div>
  <div class="ca-toolbar">
    <div class="ca-seg" role="tablist" aria-label="排序">
      <button type="button" data-user-sort="latest" class="${sortOn("latest")}">最新</button>
      <button type="button" data-user-sort="oldest" class="${sortOn("oldest")}">最早</button>
      <button type="button" data-user-sort="maxX" class="${sortOn("maxX")}">最高倍</button>
      <button type="button" data-user-sort="nowX" class="${sortOn("nowX")}">当前倍</button>
      <button type="button" data-user-sort="mcap" class="${sortOn("mcap")}">喊单市值</button>
    </div>
    <div class="ca-seg" role="tablist" aria-label="日期">
      <button type="button" data-user-range="all" class="${rangeOn("all")}">全部</button>
      <button type="button" data-user-range="today" class="${rangeOn("today")}">今天</button>
      <button type="button" data-user-range="7d" class="${rangeOn("7d")}">近 7 天</button>
      <button type="button" data-user-range="30d" class="${rangeOn("30d")}">近 30 天</button>
    </div>
    <div class="ca-seg" role="tablist" aria-label="胜负">
      <button type="button" data-user-win="all" class="${winOn("all")}">全部</button>
      <button type="button" data-user-win="win" class="${winOn("win")}">已胜</button>
      <button type="button" data-user-win="pending" class="${winOn("pending")}">待定</button>
      <button type="button" data-user-win="lose" class="${winOn("lose")}">未到 50%</button>
    </div>
  </div>
  ${refreshBar(user.userId, all)}
  <p class="ca-filter-hint">${calls.length === all.length ? `${all.length} 条` : `显示 ${calls.length} / ${all.length} 条`}</p>`;
  if (!all.length) {
    box.innerHTML = `${head}<p class="ca-empty">这个人还没有记入有效 CA。</p>`;
    bindBrokenAvatars(box);
    return;
  }
  if (!calls.length) {
    box.innerHTML = `${head}<p class="ca-empty">当前筛选下没有 CA。</p>`;
    bindBrokenAvatars(box);
    return;
  }
  box.innerHTML = head + calls.map((item) => {
    const symbol = item.symbol ? `$${esc(item.symbol)}` : esc(item.address.slice(0, 8));
    const status = callStatus(item);
    const excludedTip = item.excluded === "bigcap"
      ? "喊单时市值 ≥ 3000 万美元，多是在聊已经起来的币，不计入榜单和胜率"
      : "识别不出代币或所在链，不计入榜单和胜率";
    const win = status === "excluded"
      ? `<span class="ca-pill" title="${excludedTip}"><span class="ca-k">结果</span><b>不计入</b></span>`
      : status === "win"
      ? `<span class="ca-pill win" title="喊单后最高 ≥ 该用户首次喊单市值的 1.5 倍（涨幅 50%）"><span class="ca-k">结果</span><b>胜</b></span>`
      : status === "pending"
        ? `<span class="ca-pill" title="喊单不满 ${pendingHours()} 小时、还没到 1.5 倍，暂不计入胜率"><span class="ca-k">结果</span><b>待定</b></span>`
        : `<span class="ca-pill" title="喊单 ${pendingHours()} 小时后仍未到首次喊单市值的 1.5 倍"><span class="ca-k">结果</span><b>未到 50%</b></span>`;
    const first = item.isFirst ? `<span class="wf-debut">所有群首发</span>` : "";
    const when = window.WechatFeed.formatDateTime
      ? window.WechatFeed.formatDateTime(item.calledAt)
      : window.WechatFeed.formatTime(item.calledAt);
    return `<article class="ca-call">
      <div class="ca-call-top">
        ${tokenLogo(item)}
        <strong>${symbol}</strong>
        ${first}
        ${win}
        ${window.WechatFeed.chainBadge ? window.WechatFeed.chainBadge(item.chain) : `<span class="ca-pill"><span class="ca-k">链</span><b>${esc(item.chain || "")}</b></span>`}
      </div>
      <div class="ca-call-x">
        <span class="ca-pill"><span class="ca-k">喊单市值</span><b>${esc(moneyText(item.callMcap))}</b></span>
        <span class="ca-pill"><span class="ca-k">当前倍</span><b>${esc(item.nowXText || "—")}</b></span>
        <span class="ca-pill max"><span class="ca-k">最高倍</span><b>${esc(item.maxXText || "—")}</b></span>
      </div>
      <div class="ca-call-meta">${esc(item.groupName || "")}${when ? ` · <time>${esc(when)}</time>` : ""} · ${esc(item.address)}</div>
    </article>`;
  }).join("");
  bindBrokenAvatars(box);
  bindTokenLogos([box]);
}

function renderBoardPage() {
  const title = document.querySelector("#ca-page-title");
  const sub = document.querySelector("#ca-page-sub");
  const box = document.querySelector("#ca-page-body");
  const rows = state.board || [];
  const stats = state.boardStats || {};
  const starred = new Set(state.settings.starred_users || []);
  title.textContent = "CA 发现榜";
  const esc = window.WechatFeed.escapeText;
  const rule = `<span class="ca-win-rule" title="相对该用户自己第一次喊到这个 CA 时的市值；喊单不满 ${pendingHours()} 小时且还没到的记为待定；喊单市值 ≥ 3000 万美元或识别不出代币 / 链的单不计入">胜：喊单后最高 ≥ 1.5 倍（涨幅 50%）</span>`;
  const dormant = stats.dormant
    ? ` · <span title="超过 24 小时没人再喊、现市值不到 ${esc(moneyText(stats.dormantMcap || 15000))} 的暂停刷新，再被喊到自动恢复">${stats.dormant} 个休眠</span>`
    : "";
  const final = stats.final
    ? ` · <span title="最后一次被喊超过 ${stats.finalDays || 7} 天，倍数已定格，不再自动刷新；再被喊到自动恢复，也可在详情页手动刷新">${stats.final} 个已定格</span>`
    : "";
  sub.innerHTML = stats.tokens
    ? `${stats.users || rows.length} 人 · ${stats.tokens} 个 CA · ${rule}${dormant}${final}`
    : `按喊单次数、胜率和平均倍数综合打分 · ${rule}`;
  const rangeOn = (key) => ((state.boardRange || "all") === key ? " on" : "");
  const todayHint = (state.boardRange || "all") === "today"
    ? `<p class="ca-filter-hint">今天的单大多还不满 ${pendingHours()} 小时，没到 1.5 倍的记为待定、不进胜率，得分会偏低。</p>`
    : "";
  const toolbar = `<div class="ca-toolbar">
    ${boardTabs("board")}
    <div class="ca-seg" role="tablist" aria-label="统计范围">
      <button type="button" data-board-range="all" class="${rangeOn("all")}">全部</button>
      <button type="button" data-board-range="30d" class="${rangeOn("30d")}">近 30 天</button>
      <button type="button" data-board-range="7d" class="${rangeOn("7d")}">近 7 天</button>
      <button type="button" data-board-range="today" class="${rangeOn("today")}">今天</button>
    </div>
  </div>${todayHint}`;
  if (!rows.length) {
    box.innerHTML = `${toolbar}<p class="ca-empty">${
      (state.boardRange || "all") === "all"
        ? "还没有 CA 发现记录。群里出现合约并查出市值后会记在这里。"
        : "这个时间范围内还没有喊单。"
    }</p>`;
    return;
  }
  // 人多时先渲染前 boardLimit 个，往下点「显示更多」再加。
  const shown = rows.slice(0, state.boardLimit || 100);
  const more = rows.length > shown.length
    ? `<button type="button" class="ca-more" data-board-more>显示更多（还有 ${rows.length - shown.length} 人）</button>`
    : "";
  box.innerHTML = toolbar + shown.map((row) => personRow(row, starred)).join("") + more;
  bindBrokenAvatars(box);
}

function renderBoard() {
  const page = document.querySelector("#ca-page");
  const route = boardRoute();
  renderStrip();
  if (!boardEnabled()) {
    document.body.classList.remove("is-board");
    if (page) page.hidden = true;
    if (route.view !== "feed" && location.hash) location.hash = "";
    return;
  }
  document.body.classList.toggle("is-board", route.view !== "feed");
  if (!page) return;
  if (route.view === "feed") {
    page.hidden = true;
    return;
  }
  page.hidden = false;
  const box = document.querySelector("#ca-page-body");
  if (route.view === "tokens") {
    renderTokenPage();
    return;
  }
  // 另外两页整段重写 body，CA 倍数榜下次进来要重建骨架。
  if (box) delete box.dataset.view;
  if (route.view === "user") renderUserPage(route.userId);
  else renderBoardPage();
}

function boardTabs(active) {
  const on = (key) => (active === key ? " on" : "");
  return `<div class="ca-seg ca-tabs" role="tablist" aria-label="榜单">
    <button type="button" data-board-tab="board" class="${on("board")}">喊单人榜</button>
    <button type="button" data-board-tab="board-ca" class="${on("board-ca")}">CA 倍数榜</button>
  </div>`;
}

const TOKEN_RANGE_TEXT = { today: "今天", "3d": "近 3 天", week: "本周", month: "本月" };

function sortTokens(rows, sort) {
  const list = [...(rows || [])];
  list.sort((a, b) => {
    if (sort === "latest") return (b.calledAt || 0) - (a.calledAt || 0);
    if (sort === "nowX") return (b.nowX || 0) - (a.nowX || 0) || (b.calledAt || 0) - (a.calledAt || 0);
    return (b.maxX || 0) - (a.maxX || 0) || (b.calledAt || 0) - (a.calledAt || 0);
  });
  return list;
}

// 代币头像：有 logo 用 logo，加载失败或没有时用首字母（失败替换见 bindTokenLogos）。
function tokenLogo(item) {
  const esc = window.WechatFeed.escapeText;
  const letter = esc(String(item.symbol || item.address || "?").slice(0, 1));
  if (item.logo) {
    return `<img class="wf-token-logo ca-tok-logo" src="${esc(item.logo)}" data-letter="${letter}" alt="" loading="lazy" />`;
  }
  return `<span class="wf-token-logo wf-token-fallback ca-tok-logo">${letter}</span>`;
}

function bindTokenLogos(nodes) {
  for (const node of nodes || []) {
    for (const img of node.querySelectorAll("img.ca-tok-logo")) {
      img.addEventListener("error", () => {
        const span = document.createElement("span");
        span.className = "wf-token-logo wf-token-fallback ca-tok-logo";
        span.textContent = img.dataset.letter || "?";
        img.replaceWith(span);
      }, { once: true });
    }
  }
}

function tokenRow(item, index) {
  const esc = window.WechatFeed.escapeText;
  const label = item.symbol ? `$${esc(item.symbol)}` : esc(item.address.slice(0, 8));
  const symbol = item.url
    ? `<a class="ca-tok-sym" href="${esc(item.url)}" target="_blank" rel="noreferrer" title="${esc(item.name || item.symbol || "")} · 在 GMGN 打开">${label}</a>`
    : label;
  const chain = window.WechatFeed.chainBadge
    ? window.WechatFeed.chainBadge(item.chain)
    : `<span class="ca-pill"><span class="ca-k">链</span><b>${esc(item.chain || "")}</b></span>`;
  const first = item.isFirst ? `<span class="wf-debut" title="他也是所有群里第一个喊这个 CA 的人">所有群首发</span>` : "";
  const bigcap = item.excluded === "bigcap"
    ? `<span class="ca-pill" title="喊单时市值 ≥ 3000 万美元，不计入喊单人榜和胜率">大市值</span>`
    : "";
  const win = (item.maxX || 0) >= 1.5 ? " hit" : "";
  const when = window.WechatFeed.formatDateTime
    ? window.WechatFeed.formatDateTime(item.calledAt)
    : window.WechatFeed.formatTime(item.calledAt);
  const name = esc(item.callerName || item.callerId || "");
  const who = item.callerId
    ? `<button type="button" class="ca-tok-who" data-ca-user="${esc(item.callerId)}" title="看他的全部喊单">${name}</button>`
    : name;
  return `<article class="ca-call ca-tok" data-rank="${index + 1}">
    <div class="ca-call-top">
      ${medalSvg(index + 1, 24)}
      ${tokenLogo(item)}
      <strong>${symbol}</strong>
      ${chain}
      ${first}
      ${bigcap}
      <span class="ca-pill" title="范围内喊过这个 CA 的人数"><span class="ca-k">喊单</span><b>${item.callers || 1} 人</b></span>
      <button type="button" class="ca-tok-copy" data-tok-copy="${esc(item.address)}">复制</button>
    </div>
    <div class="ca-call-x">
      <span class="ca-pill max${win}" title="喊单后最高 ÷ 范围内首喊市值"><span class="ca-k">最高倍</span><b>${esc(item.maxXText || "—")}</b></span>
      <span class="ca-pill"><span class="ca-k">当前倍</span><b>${esc(item.nowXText || "—")}</b></span>
      <span class="ca-pill"><span class="ca-k">首喊市值</span><b>${esc(moneyText(item.callMcap))}</b></span>
      <span class="ca-pill"><span class="ca-k">现市值</span><b>${esc(moneyText(item.lastMcap))}</b></span>
    </div>
    <div class="ca-call-meta">首喊 ${who}${item.groupName ? ` · ${esc(item.groupName)}` : ""}${when ? ` · <time>${esc(when)}</time>` : ""} · ${esc(item.address)}</div>
  </article>`;
}

function renderTokenPage() {
  const title = document.querySelector("#ca-page-title");
  const sub = document.querySelector("#ca-page-sub");
  const box = document.querySelector("#ca-page-body");
  if (!box) return;
  const esc = window.WechatFeed.escapeText;
  const all = state.tokens || [];
  const range = state.tokenRange || "today";
  const sort = state.tokenSort || "maxX";
  title.textContent = "CA 倍数榜";
  const since = state.tokenSince
    ? `${window.WechatFeed.formatDateTime(state.tokenSince).slice(0, -3)} 起`
    : TOKEN_RANGE_TEXT[range] || range;
  const hits = all.filter((item) => (item.maxX || 0) >= 1.5).length;
  sub.innerHTML = `${esc(since)} · ${all.length} 个 CA${all.length ? ` · ${hits} 个到过 1.5 倍` : ""} · <span title="每个 CA 以这段时间里第一个喊它的人的喊单市值为基准；最高倍是喊单之后的 K 线高点">基准：范围内首喊市值</span>`;
  if (box.dataset.view !== "tokens") {
    box.innerHTML = `<div class="ca-tok-head"></div><div class="ca-tok-list"></div><div class="ca-tok-foot"></div>`;
    box.dataset.view = "tokens";
  }
  const rangeOn = (key) => (range === key ? " on" : "");
  const sortOn = (key) => (sort === key ? " on" : "");
  const head = `<div class="ca-toolbar">
    ${boardTabs("board-ca")}
    <div class="ca-seg" role="tablist" aria-label="日期">
      ${Object.entries(TOKEN_RANGE_TEXT).map(([key, text]) => `<button type="button" data-token-range="${key}" class="${rangeOn(key)}">${text}</button>`).join("")}
    </div>
    <div class="ca-seg" role="tablist" aria-label="排序">
      <button type="button" data-token-sort="maxX" class="${sortOn("maxX")}">最高倍</button>
      <button type="button" data-token-sort="nowX" class="${sortOn("nowX")}">当前倍</button>
      <button type="button" data-token-sort="latest" class="${sortOn("latest")}">最新</button>
    </div>
  </div>${all.length ? "" : `<p class="ca-empty">${esc(TOKEN_RANGE_TEXT[range] || range)}还没有喊单。</p>`}`;
  const headBox = box.querySelector(".ca-tok-head");
  if (headBox.__wfHtml !== head) {
    headBox.innerHTML = head;
    headBox.__wfHtml = head;
  }
  const shown = sortTokens(all, sort).slice(0, state.tokenLimit || 100);
  const created = window.WechatFeed.syncList(
    box.querySelector(".ca-tok-list"),
    shown,
    (item) => `${item.chain}|${item.address}`,
    tokenRow,
  );
  bindTokenLogos(created);
  const left = all.length - shown.length;
  const foot = left > 0
    ? `<button type="button" class="ca-more" data-token-more>显示更多（还有 ${left} 个）</button>`
    : "";
  const footBox = box.querySelector(".ca-tok-foot");
  if (footBox.__wfHtml !== foot) {
    footBox.innerHTML = foot;
    footBox.__wfHtml = foot;
  }
}

async function starFromBoard(userId) {
  if (!userId) return;
  const current = new Set(state.settings.starred_users || []);
  const colors = { ...(state.settings.star_colors || {}) };
  if (current.has(userId)) {
    current.delete(userId);
    delete colors[userId];
  } else {
    current.add(userId);
    colors[userId] = colors[userId] || "amber";
  }
  await saveSettings({ starred_users: Array.from(current), star_colors: colors });
  renderBoard();
}

async function onBoardHash() {
  const route = boardRoute();
  if (route.view === "user" && route.userId) {
    await loadUserCalls(route.userId);
  }
  if (route.view === "tokens") await loadTokens();
  renderBoard();
}

async function readJson(response) {
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload.detail || "请求失败");
  }
  return payload;
}

async function saveSettings(patch, { skipFeed = false } = {}) {
  const settings = await readJson(
    await fetch("/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    }),
  );
  mergeSettings(settings);
  if (skipFeed) {
    gmgn.checked = Boolean(state.settings.gmgn_overlay);
    floatPanel.checked = Boolean(state.settings.float_panel);
    renderKey();
    renderRuntime();
    renderMode();
    renderSurfaceModes();
    renderGroups();
    renderBlocked();
    renderBoard();
  } else {
    render();
  }
  return state.settings;
}

async function loadFeed({ reset = false, caOnly = Boolean(state.settings.ca_only) } = {}) {
  const key = feedKey(caOnly);
  const cache = state.feeds[key];
  if (cache.loading) {
    while (cache.loading) {
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    if (key === feedKey()) {
      syncViewFromCache();
      renderFeed();
    }
    return;
  }
  if (!reset && cache.loaded && !cache.hasMore) return;
  cache.loading = true;
  if (key === feedKey()) {
    state.loadingMore = true;
    renderFeed();
  }
  try {
    const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
    if (caOnly) params.set("ca_only", "true");
    if (!reset && cache.oldest) {
      params.set("before", String(cache.oldest));
      if (cache.oldestReceived) params.set("before_received", String(cache.oldestReceived));
    }
    const payload = await readJson(await fetch(`/api/messages?${params}`));
    const incoming = payload.messages || [];
    if (reset) {
      cache.messages = incoming;
    } else {
      const seen = new Set(cache.messages.map((item) => item.id));
      cache.messages = cache.messages.concat(incoming.filter((item) => !seen.has(item.id)));
    }
    cache.hasMore = Boolean(payload.has_more);
    cache.loaded = true;
    if (incoming.length) {
      const last = incoming[incoming.length - 1];
      cache.oldest = Number(last.createTime) || 0;
      cache.oldestReceived = Number(last.receivedAt) || 0;
    }
    if (reset && !incoming.length) {
      cache.oldest = 0;
      cache.oldestReceived = 0;
    }
  } finally {
    cache.loading = false;
    if (key === feedKey()) {
      syncViewFromCache();
      renderFeed();
    }
  }
}

async function addGroup(id, name) {
  const next = state.settings.groups.filter((item) => item.id !== id);
  next.push({ id, name: name || "" });
  const blocked = (state.settings.blocked_groups || []).filter((item) => item !== id);
  await saveSettings({ groups: next, blocked_groups: blocked });
  setNotice(`已监控 ${name || id}`);
}

async function removeGroup(id) {
  if (!id) return;
  const next = (state.settings.groups || []).filter((item) => item.id !== id);
  const allFeed = (state.settings.all_feed_groups || []).filter((item) => item !== id);
  const caFeed = (state.settings.ca_feed_groups || []).filter((item) => item !== id);
  const users = { ...(state.settings.group_users || {}) };
  delete users[id];
  await saveSettings({
    groups: next,
    all_feed_groups: allFeed,
    ca_feed_groups: caFeed,
    group_users: users,
  });
  setNotice(`已停止监控 ${groupLabel(id, id)}`);
}

async function reloadFeeds() {
  state.feeds.all = emptyFeedCache();
  state.feeds.ca = emptyFeedCache();
  await loadFeed({ reset: true });
  loadFeed({ reset: true, caOnly: !state.settings.ca_only }).catch(() => {});
}

async function muteGroup(groupId) {
  if (!groupId) return;
  const blocked = Array.from(new Set([...(state.settings.blocked_groups || []), groupId]));
  await saveSettings({ blocked_groups: blocked });
  setNotice("已屏蔽这个群。点上方红色按钮可恢复。");
}

async function unmuteGroup(groupId) {
  const blocked = (state.settings.blocked_groups || []).filter((item) => item !== groupId);
  await saveSettings({ blocked_groups: blocked }, { skipFeed: true });
  renderBlocked();
  renderGroups();
  await reloadFeeds();
}

async function muteUser(userId) {
  if (!userId) return;
  const blocked = Array.from(new Set([...(state.settings.blocked_users || []), userId]));
  await saveSettings({ blocked_users: blocked });
  setNotice("已屏蔽这个人的发言。点上方红色按钮可恢复。");
}

async function unmuteUser(userId) {
  const blocked = (state.settings.blocked_users || []).filter((item) => item !== userId);
  await saveSettings({ blocked_users: blocked }, { skipFeed: true });
  renderBlocked();
  renderGroups();
  renderFeed();
  await reloadFeeds();
}

async function toggleMuteUser(userId) {
  if (!userId) return;
  if ((state.settings.blocked_users || []).includes(userId)) {
    await unmuteUser(userId);
    return;
  }
  await muteUser(userId);
}

function pickStarColor(anchor, current) {
  const colors = window.WechatFeed?.starColors || [];
  return new Promise((resolve) => {
    const host = document.createElement("div");
    host.className = "star-palette";
    const rect = anchor.getBoundingClientRect();
    host.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - 210))}px`;
    host.style.top = `${Math.min(rect.bottom + 6, window.innerHeight - 88)}px`;
    host.innerHTML = `${colors
      .map((item) => `<button type="button" data-color="${item.id}" title="${item.name}" style="background:${item.hex};outline:${current === item.id ? "2px solid #111" : "none"}"></button>`)
      .join("")}<button type="button" data-color="">取消</button>`;
    const close = (value) => {
      host.remove();
      document.removeEventListener("mousedown", outside);
      resolve(value);
    };
    const outside = (event) => {
      if (!host.contains(event.target)) close(null);
    };
    host.addEventListener("click", (event) => {
      const button = event.target.closest("[data-color]");
      if (!button) return;
      close(button.dataset.color);
    });
    document.body.append(host);
    setTimeout(() => document.addEventListener("mousedown", outside), 0);
  });
}

async function toggleStar(userId, anchor) {
  if (!userId) return;
  const current = new Set(state.settings.starred_users || []);
  const colors = { ...(state.settings.star_colors || {}) };
  const picked = await pickStarColor(anchor, current.has(userId) ? colors[userId] || "amber" : "");
  if (picked === null) return;
  if (!picked) {
    current.delete(userId);
    delete colors[userId];
  } else {
    current.add(userId);
    colors[userId] = picked;
  }
  await saveSettings({ starred_users: Array.from(current), star_colors: colors });
}

function ask(title, value) {
  const root = document.querySelector("#dialog");
  const titleNode = document.querySelector("#dialog-title");
  const input = document.querySelector("#dialog-input");
  const ok = root.querySelector("[data-ok]");
  const cancel = root.querySelector("[data-cancel]");
  titleNode.textContent = title;
  input.value = value || "";
  root.hidden = false;
  input.focus();
  input.select();
  return new Promise((resolve) => {
    const finish = (result) => {
      root.hidden = true;
      ok.onclick = null;
      cancel.onclick = null;
      root.onclick = null;
      resolve(result);
    };
    ok.onclick = () => finish(input.value);
    cancel.onclick = () => finish(null);
    root.onclick = (event) => {
      if (event.target === root) finish(null);
    };
    input.onkeydown = (event) => {
      if (event.key === "Enter") finish(input.value);
      if (event.key === "Escape") finish(null);
    };
  });
}

async function remarkUser(userId, current) {
  const next = await ask("给这个人的备注", current || "");
  if (next === null) return;
  const remarks = { ...(state.settings.user_remarks || {}) };
  if (next.trim()) remarks[userId] = next.trim();
  else delete remarks[userId];
  await saveSettings({ user_remarks: remarks });
}

async function remarkGroup(groupId, current) {
  const next = await ask("给这个群的备注", current || "");
  if (next === null) return;
  const remarks = { ...(state.settings.group_remarks || {}) };
  if (next.trim()) remarks[groupId] = next.trim();
  else delete remarks[groupId];
  await saveSettings({ group_remarks: remarks });
}

async function setCaOnly(enabled) {
  state.settings.ca_only = Boolean(enabled);
  syncViewFromCache();
  renderMode();
  renderFeed();
  try {
    await saveSettings({ ca_only: Boolean(enabled) }, { skipFeed: true });
    const cache = activeCache();
    if (!cache.loaded) await loadFeed({ reset: true, caOnly: Boolean(enabled) });
  } catch (error) {
    setNotice(error.message);
  }
}

async function setSurfaceCaOnly(surface, enabled) {
  const key = surfaceCaKey(surface);
  try {
    await saveSettings({ [key]: Boolean(enabled) }, { skipFeed: true });
    renderSurfaceModes();
  } catch (error) {
    setNotice(error.message);
  }
}

async function load() {
  const [settings, health] = await Promise.all([
    readJson(await fetch("/api/settings")),
    readJson(await fetch("/api/health")),
  ]);
  mergeSettings(settings);
  state.runtime = health.runtime || state.runtime;
  applyFolds();
  render();
  // 榜单不依赖信息流，和首屏一起发，不用等首屏返回。
  loadBoard().catch(() => {});
  loadOpenChats();
  await loadFeed({ reset: true, caOnly: Boolean(state.settings.ca_only) });
  loadFeed({ reset: true, caOnly: !state.settings.ca_only }).catch(() => {});
  if (window.WechatFeed.startFreshTick) window.WechatFeed.startFreshTick(document);
}

query.addEventListener("input", () => {
  state.query = query.value;
  renderFeed();
});

const groupQuery = document.querySelector("#group-query");
groupQuery.value = ui.groupQuery || "";
groupQuery.addEventListener("input", () => {
  ui.groupQuery = groupQuery.value;
  saveUi();
  renderGroups();
});

directoryQuery.addEventListener("input", () => {
  state.directoryQuery = directoryQuery.value;
  renderDirectory();
});

modeAll.addEventListener("click", () => setCaOnly(false));
modeCa.addEventListener("click", () => setCaOnly(true));

for (const root of document.querySelectorAll(".surface-mode")) {
  root.addEventListener("click", (event) => {
    const button = event.target.closest("[data-mode]");
    if (!button) return;
    setSurfaceCaOnly(root.dataset.surface, button.dataset.mode === "ca");
  });
}

gmgn.addEventListener("change", async () => {
  try {
    await saveSettings({ gmgn_overlay: gmgn.checked });
    setNotice(gmgn.checked ? "已打开 gmgn 信息流插入。刷新 gmgn 页面后会出现微信卡片。" : "gmgn 信息流插入已关闭。");
  } catch (error) {
    gmgn.checked = Boolean(state.settings.gmgn_overlay);
    setNotice(error.message);
  }
});

floatPanel.addEventListener("change", async () => {
  try {
    await saveSettings({ float_panel: floatPanel.checked });
    setNotice(floatPanel.checked ? "已打开白名单网页浮窗。" : "白名单网页浮窗已关闭。");
  } catch (error) {
    floatPanel.checked = Boolean(state.settings.float_panel);
    setNotice(error.message);
  }
});

document.querySelector("#add-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const id = document.querySelector("#group-id").value.trim();
  const name = document.querySelector("#group-name").value.trim();
  try {
    await addGroup(id, name);
    event.target.reset();
  } catch (error) {
    setNotice(error.message);
  }
});

document.querySelector("#fold-groups").addEventListener("toggle", (event) => {
  if (event.target.open) loadOpenChats();
});

document.querySelector("#load-groups").addEventListener("click", async () => {
  setNotice("正在读取本机群列表");
  loadOpenChats();
  try {
    const payload = await readJson(await fetch("/api/groups"));
    state.directory = payload.groups || [];
    const named = Object.fromEntries(state.directory.map((item) => [item.id, item.name || ""]));
    const nextGroups = (state.settings.groups || []).map((item) => {
      const current = item.name || "";
      const incoming = named[item.id] || "";
      if (current && !current.endsWith("@chatroom")) return item;
      if (incoming && !incoming.endsWith("@chatroom")) return { ...item, name: incoming };
      return item;
    });
    if (JSON.stringify(nextGroups) !== JSON.stringify(state.settings.groups)) {
      await saveSettings({ groups: nextGroups });
    }
    renderDirectory();
    setNotice(
      state.directory.length
        ? "输入关键字筛选群。勾选加入监控，取消勾选即从监控里移除。"
        : "没有读到微信群会话。",
    );
  } catch (error) {
    setNotice(error.message);
  }
});

document.querySelector("#demo").addEventListener("click", async () => {
  try {
    await readJson(await fetch("/api/demo", { method: "POST" }));
  } catch (error) {
    setNotice(error.message);
  }
});

document.querySelector("#clear").addEventListener("click", async () => {
  if (!window.confirm("清空本地缓存的全部群消息记录？\n监控群、备注、星标等设置不受影响，此操作不可撤销。")) return;
  try {
    await readJson(await fetch("/api/messages", { method: "DELETE" }));
  } catch (error) {
    setNotice(error.message);
  }
});

document.querySelector("#gmgn-key").addEventListener("input", () => {
  document.querySelector("#gmgn-key").dataset.dirty = "1";
});

document.querySelector("#save-key").addEventListener("click", async () => {
  const key = document.querySelector("#gmgn-key").value.trim();
  try {
    await saveSettings({ gmgn_api_key: key });
    document.querySelector("#gmgn-key").dataset.dirty = "";
    setNotice(key ? "GMGN Key 已保存，新合约会走 OpenAPI 补全头像和税率。" : "已清空 GMGN Key。");
  } catch (error) {
    setNotice(error.message);
  }
});

let imagePreview = null;

function sizeToBox(el, maxW, maxH) {
  const nw = el.naturalWidth;
  const nh = el.naturalHeight;
  if (!nw || !nh) return false;
  const scale = Math.min(maxW / nw, maxH / nh);
  el.style.width = `${Math.round(nw * scale)}px`;
  el.style.height = `${Math.round(nh * scale)}px`;
  return true;
}

function placePreview(el, img) {
  const rect = img.getBoundingClientRect();
  const previewWidth = el.offsetWidth || Math.min(480, window.innerWidth - 24);
  const previewHeight = el.offsetHeight || 80;
  let left = rect.right + 12;
  if (left + previewWidth > window.innerWidth - 8) left = Math.max(8, rect.left - previewWidth - 12);
  const top = Math.max(8, Math.min(rect.top, window.innerHeight - previewHeight - 8));
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
}

function showImagePreview(img) {
  const src = img.currentSrc || img.getAttribute("src") || "";
  if (!src) return;
  if (!imagePreview) {
    imagePreview = document.createElement("img");
    imagePreview.alt = "预览";
    imagePreview.style.cssText = "position:fixed;z-index:40;border-radius:12px;box-shadow:0 18px 50px rgba(0,0,0,.38);pointer-events:none;background:#111;object-fit:contain;";
    document.body.append(imagePreview);
  }
  const full = img.dataset.wfFull;
  const maxW = Math.min(480, window.innerWidth - 24);
  const maxH = Math.min(560, window.innerHeight - 24);
  const layout = () => {
    sizeToBox(imagePreview, maxW, maxH);
    placePreview(imagePreview, img);
  };
  imagePreview.onload = layout;
  imagePreview.onerror = full ? () => {
    imagePreview.onerror = null;
    imagePreview.src = src;
  } : null;
  imagePreview.src = full || src;
  if (imagePreview.complete) layout();
  imagePreview.hidden = false;
}

function hideImagePreview() {
  if (imagePreview) imagePreview.hidden = true;
}

function showImageLightbox(img) {
  hideImagePreview();
  const src = img.currentSrc || img.getAttribute("src") || "";
  if (!src) return;
  const full = img.dataset.wfFull;
  const overlay = document.createElement("div");
  overlay.style.cssText = "position:fixed;inset:0;z-index:80;background:rgba(0,0,0,.78);display:flex;align-items:center;justify-content:center;cursor:zoom-out;";
  const picture = document.createElement("img");
  picture.alt = "";
  picture.style.cssText = "border-radius:12px;box-shadow:0 18px 50px rgba(0,0,0,.45);background:#111;object-fit:contain;";
  const maxW = window.innerWidth * 0.92;
  const maxH = window.innerHeight * 0.92;
  picture.onload = () => sizeToBox(picture, maxW, maxH);
  picture.onerror = full ? () => {
    picture.onerror = null;
    picture.src = src;
  } : null;
  picture.src = full || src;
  overlay.append(picture);
  overlay.addEventListener("click", () => overlay.remove());
  document.body.append(overlay);
}

feed.addEventListener("mouseover", (event) => {
  const img = event.target.closest(".wf-media, .wf-emoji");
  if (img) showImagePreview(img);
});

feed.addEventListener("mouseout", (event) => {
  const img = event.target.closest(".wf-media, .wf-emoji");
  if (!img) return;
  if (event.relatedTarget && img.contains(event.relatedTarget)) return;
  hideImagePreview();
});

feed.addEventListener("click", (event) => {
  if (event.target.closest("a.wf-text-link, a.wf-token-link")) return;
  const fmtBtn = event.target.closest("[data-mcap-format]");
  if (fmtBtn) {
    const next = fmtBtn.dataset.mcapFormat === "en" ? "en" : "cn";
    saveSettings({ mcap_format: next }).catch((error) => setNotice(error.message));
    return;
  }
  const media = event.target.closest(".wf-media, .wf-emoji");
  if (media) {
    showImageLightbox(media);
    return;
  }
  const copy = event.target.closest("[data-copy]");
  if (copy) {
    navigator.clipboard.writeText(copy.dataset.copy || "");
    setNotice("已复制合约");
    return;
  }
  const caUser = event.target.closest("[data-ca-user]");
  if (caUser) {
    openBoardUser(caUser.dataset.caUser);
    return;
  }
  const star = event.target.closest("[data-star]");
  if (star) {
    const card = star.closest(".wf-card");
    toggleStar(card && card.dataset.user, star);
    return;
  }
  const muteUserBtn = event.target.closest("[data-mute-user]");
  if (muteUserBtn) {
    const card = muteUserBtn.closest(".wf-card");
    muteUser(card && card.dataset.user).catch((error) => setNotice(error.message));
    return;
  }
  const mute = event.target.closest("[data-mute]");
  if (mute) {
    const card = mute.closest(".wf-card");
    muteGroup(card && card.dataset.group);
    return;
  }
  const user = event.target.closest("[data-remark-user]");
  if (user) {
    const card = user.closest(".wf-card");
    remarkUser(card && card.dataset.user, user.textContent);
    return;
  }
  const group = event.target.closest("[data-remark-group]");
  if (group) {
    const card = group.closest(".wf-card");
    remarkGroup(card && card.dataset.group, group.textContent);
  }
});

const source = new EventSource("/api/events");
source.onmessage = (event) => {
  const payload = JSON.parse(event.data);
  if (payload.type === "hello" || payload.type === "status") {
    state.runtime = payload.status || state.runtime;
    if (payload.settings) mergeSettings(payload.settings);
    renderRuntime();
    renderKey();
    return;
  }
  if (payload.type === "settings" && payload.settings) {
    mergeSettings(payload.settings);
    if (groupUsersDirty) {
      renderRuntime();
      renderKey();
      return;
    }
    render();
    scheduleBoard();
    return;
  }
  if (payload.type === "ca-board") {
    scheduleBoard();
    return;
  }
  if (payload.type === "cleared") {
    state.feeds.all = emptyFeedCache();
    state.feeds.ca = emptyFeedCache();
    syncViewFromCache();
    renderFeed();
    // 清空或在数据管理里删了一段消息：重新拉第一页，不留空白。
    loadFeed({ reset: true, caOnly: Boolean(state.settings.ca_only) }).catch(() => {});
    return;
  }
  if (payload.type === "patch" && payload.card) {
    const apply = (list) => list.map((item) => (item.id === payload.card.id ? payload.card : item));
    state.feeds.all.messages = apply(state.feeds.all.messages);
    state.feeds.ca.messages = apply(state.feeds.ca.messages);
    syncViewFromCache();
    renderFeed();
    if ((payload.card.tokenCards || []).length) scheduleBoard();
    return;
  }
  if (payload.type === "message" && payload.card) {
    // 按发送时间插到正确位置：开放接口的消息可能晚到，不能一律放最顶上。
    const remember = (cache, card) => {
      if (cache.messages.some((item) => item.id === card.id)) return;
      const time = Number(card.createTime) || 0;
      const received = Number(card.receivedAt) || 0;
      const index = cache.messages.findIndex((item) => {
        const other = Number(item.createTime) || 0;
        return other < time || (other === time && (Number(item.receivedAt) || 0) < received);
      });
      if (index >= 0) cache.messages.splice(index, 0, card);
      // 比已加载的都旧：还有下一页就留给翻页去取，免得打乱翻页游标。
      else if (!cache.hasMore) cache.messages.push(card);
    };
    remember(state.feeds.all, payload.card);
    if ((payload.card.addresses || []).length) remember(state.feeds.ca, payload.card);
    syncViewFromCache();
    renderFeed();
    if ((payload.card.cas || payload.card.tokenCards || []).length) scheduleBoard();
  }
};

const toTop = document.querySelector("#to-top");
let toTopFrame = 0;
window.addEventListener(
  "scroll",
  () => {
    if (toTopFrame) return;
    toTopFrame = requestAnimationFrame(() => {
      toTopFrame = 0;
      // 往下滑超过一屏才出现「回到最新」。
      toTop.hidden = window.scrollY < Math.max(600, window.innerHeight);
    });
  },
  { passive: true },
);
toTop.addEventListener("click", () => window.scrollTo({ top: 0, behavior: "smooth" }));

const sentinel = new IntersectionObserver((entries) => {
  if (entries.some((entry) => entry.isIntersecting)) {
    loadFeed().catch((error) => setNotice(error.message));
  }
});
sentinel.observe(more);

document.querySelector("#ca-board-on")?.addEventListener("change", async (event) => {
  const on = Boolean(event.target.checked);
  try {
    await saveSettings({ ca_board: on }, { skipFeed: true });
    if (!on && boardRoute().view !== "feed") location.hash = "";
    await loadBoard();
  } catch (error) {
    event.target.checked = boardEnabled();
    setNotice(error.message);
  }
});

document.addEventListener("click", (event) => {
  const star = event.target.closest("[data-board-star]");
  if (star) {
    event.preventDefault();
    event.stopPropagation();
    starFromBoard(star.dataset.boardStar).catch((error) => setNotice(error.message));
    return;
  }
  if (event.target.closest("[data-open-board]")) {
    openBoard();
    return;
  }
  if (event.target.closest("[data-board-back]")) {
    closeBoard();
    return;
  }
  const sortBtn = event.target.closest("[data-user-sort]");
  if (sortBtn) {
    event.preventDefault();
    event.stopPropagation();
    state.userSort = sortBtn.dataset.userSort || "latest";
    if (boardRoute().view === "user") renderUserPage(boardRoute().userId);
    return;
  }
  const rangeBtn = event.target.closest("[data-user-range]");
  if (rangeBtn) {
    event.preventDefault();
    event.stopPropagation();
    state.userRange = rangeBtn.dataset.userRange || "all";
    if (boardRoute().view === "user") renderUserPage(boardRoute().userId);
    return;
  }
  const refreshBtn = event.target.closest("[data-user-refresh]");
  if (refreshBtn) {
    event.preventDefault();
    event.stopPropagation();
    const route = boardRoute();
    if (route.view === "user" && route.userId && !refreshBtn.disabled) {
      startRefresh(route.userId, refreshBtn.dataset.userRefresh);
    }
    return;
  }
  const tabBtn = event.target.closest("[data-board-tab]");
  if (tabBtn) {
    event.preventDefault();
    location.hash = tabBtn.dataset.boardTab || "board";
    return;
  }
  const tokenRangeBtn = event.target.closest("[data-token-range]");
  if (tokenRangeBtn) {
    event.preventDefault();
    state.tokenRange = tokenRangeBtn.dataset.tokenRange || "today";
    state.tokenLimit = 100;
    rememberBoardChoice();
    loadTokens()
      .then(renderBoard)
      .catch((error) => setNotice(error.message));
    return;
  }
  const tokenSortBtn = event.target.closest("[data-token-sort]");
  if (tokenSortBtn) {
    event.preventDefault();
    state.tokenSort = tokenSortBtn.dataset.tokenSort || "maxX";
    rememberBoardChoice();
    renderBoard();
    return;
  }
  if (event.target.closest("[data-token-more]")) {
    event.preventDefault();
    state.tokenLimit = (state.tokenLimit || 100) + 100;
    renderBoard();
    return;
  }
  const tokCopy = event.target.closest("[data-tok-copy]");
  if (tokCopy) {
    event.preventDefault();
    navigator.clipboard.writeText(tokCopy.dataset.tokCopy || "");
    setNotice("已复制合约");
    return;
  }
  if (event.target.closest("[data-board-more]")) {
    event.preventDefault();
    state.boardLimit = (state.boardLimit || 100) + 100;
    renderBoard();
    return;
  }
  const boardRangeBtn = event.target.closest("[data-board-range]");
  if (boardRangeBtn) {
    event.preventDefault();
    event.stopPropagation();
    state.boardRange = boardRangeBtn.dataset.boardRange || "all";
    state.boardLimit = 100;
    rememberBoardChoice();
    loadBoard().catch((error) => setNotice(error.message));
    return;
  }
  const winBtn = event.target.closest("[data-user-win]");
  if (winBtn) {
    event.preventDefault();
    event.stopPropagation();
    state.userWin = winBtn.dataset.userWin || "all";
    if (boardRoute().view === "user") renderUserPage(boardRoute().userId);
    return;
  }
  const user = event.target.closest("[data-ca-user]");
  if (user && !event.target.closest("#feed")) {
    openBoardUser(user.dataset.caUser);
  }
});

window.addEventListener("hashchange", () => {
  onBoardHash().catch((error) => setNotice(error.message));
});

load().catch((error) => setNotice(error.message));
