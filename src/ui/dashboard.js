"use strict";

const byId = (id) => document.getElementById(id);
const form = byId("creator-form");
const creatorInput = byId("creator");
const limitInput = byId("limit");
const loadButton = byId("load-button");
const loadLabel = byId("load-label");
const loadIcon = byId("load-icon");
const recentList = byId("recent-list");
const clearHistory = byId("clear-history");
const favoriteButton = byId("favorite-creator");
const favoritesList = byId("favorites-list");
const ruleForm = byId("rule-form");
const ruleType = byId("rule-type");
const rulePattern = byId("rule-pattern");
const ruleError = byId("rule-error");
const rulesList = byId("rules-list");
const navigation = document.querySelectorAll(".nav-link");
const historyKey = "kemono.recent-creators";
const ignoredKey = "kemono.ignored-posts";
const rulesKey = "kemono.ignore-rules";
const favoritesKey = "kemono.favorite-creators";
const favoritesLayoutKey = "kemono.favorites-layout";
const seenKeyPrefix = "kemono.seen:";
const dateFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone: "UTC" });
const entityDecoder = document.createElement("textarea");
const feedCache = window.caches?.open("kemono-feeds-v1").catch(() => undefined);
const sessionFeedCache = new Map();
const patreonUserIds = new Map();
const sessionSeen = new Map();

let currentView;
let currentCreator;
let recent = [];
let ignored = readIgnored();
let rules = readRules();
let favorites = [];
let seenRenderFrame;
const expandedIgnoredPosts = new Set();

class Feed {
  constructor(mount, emptyMessage) {
    mount.append(byId("feed-template").content.cloneNode(true));
    const find = (selector) => mount.querySelector(selector);
    const heading = find(".feed-title");
    heading.id = `${mount.id}-title`;
    find(".feed").setAttribute("aria-labelledby", heading.id);

    this.content = find(".feed-content");
    this.grid = find(".post-grid");
    this.grid.id = `${mount.id}-posts`;
    this.count = find(".post-count");
    this.unseenCount = find(".unseen-count");
    this.ignoredCount = find(".ignored-count");
    this.cacheStatus = find(".cache-status");
    this.filter = find(".post-filter");
    this.postControls = find(".post-controls");
    this.seenFilters = find(".seen-filters");
    this.seenFilter = find(".seen-filter");
    this.seenActions = find(".seen-actions");
    this.markAllSeen = find(".mark-feed-seen");
    this.markAllUnseen = find(".mark-feed-unseen");
    this.ignoreToggle = find(".ignore-preview-toggle");
    this.ignoreForm = find(".inline-ignore-form");
    this.ignoreForm.id = `${mount.id}-ignore-preview`;
    this.ignoreToggle.setAttribute("aria-controls", this.ignoreForm.id);
    this.ignoreType = this.ignoreForm.elements.namedItem("type");
    this.ignorePattern = this.ignoreForm.elements.namedItem("pattern");
    this.ignoreAdd = find(".inline-ignore-form button");
    this.ignoreSummary = find(".ignore-preview-summary");
    this.ignoreList = find(".ignore-preview-list");
    this.layout = find(".feed-layout");
    this.state = find(".feed-state");
    this.stateTitle = find(".state-title");
    this.stateMessage = find(".state-message");
    this.stateAction = find(".state-action");
    this.announcement = find(".feed-announcement");
    this.notice = find(".feed-notice");
    this.refresh = find(".refresh-feed");
    this.emptyMessage = emptyMessage;
    this.posts = [];
    this.hiddenImages = new Set();
    this.cardPosts = new Map();

    this.filter.addEventListener("change", () => this.render());
    for (const button of this.seenFilters.querySelectorAll("button")) {
      button.addEventListener("click", () => {
        if (button === this.seenFilter) return;
        this.seenFilter.setAttribute("aria-pressed", "false");
        this.seenFilter = button;
        button.setAttribute("aria-pressed", "true");
        this.render();
      });
    }
    this.markAllSeen.addEventListener("click", () => this.markFeed(true, this.markAllSeen));
    this.markAllUnseen.addEventListener("click", () => this.markFeed(false, this.markAllUnseen));
    this.ignoreToggle.addEventListener("click", () => this.setIgnorePreview(this.ignoreForm.hidden));
    this.ignorePattern.addEventListener("input", () => this.updateIgnorePreview());
    this.ignoreType.addEventListener("change", () => {
      this.ignorePattern.placeholder = rulePlaceholder(this.ignoreType.value);
      this.updateIgnorePreview();
    });
    this.ignoreForm.addEventListener("submit", (event) => {
      event.preventDefault();
      const rule = this.updateIgnorePreview();
      if (!rule) return;
      rules.push(rule);
      this.ignorePattern.value = "";
      this.ignorePattern.focus();
      saveRules("Ignore rule added.");
      this.announcement.textContent = "Ignore rule added.";
    });
    this.stateAction.addEventListener("click", () => this.callback?.());
  }

  showState(title, message, action, callback) {
    this.grid.hidden = true;
    this.state.hidden = false;
    this.stateTitle.textContent = title;
    this.stateMessage.textContent = message;
    this.stateAction.hidden = !callback;
    this.callback = callback;
    if (callback) {
      const arrow = document.createElement("span");
      arrow.setAttribute("aria-hidden", "true");
      arrow.textContent = "→";
      this.stateAction.replaceChildren(action, arrow);
    }
    this.announcement.textContent = `${title}. ${message}`;
  }

  begin(message, { resetFilter = false, keepPosts = false } = {}) {
    this.request?.abort();
    this.request = new AbortController();
    this.notice.hidden = true;
    if (resetFilter) this.filter.value = "all";
    if (!keepPosts) {
      this.posts = [];
      this.hiddenImages.clear();
      this.grid.replaceChildren();
      this.cardPosts.clear();
      this.count.hidden = true;
      this.unseenCount.hidden = true;
      this.ignoredCount.hidden = true;
      this.cacheStatus.hidden = true;
      this.filter.disabled = true;
      this.postControls.hidden = true;
      this.setIgnorePreview(false);
      this.showState("Loading posts", message);
    }
    this.refresh.disabled = true;
    this.refresh.textContent = keepPosts ? "Refreshing…" : "Refresh";
    this.content.setAttribute("aria-busy", "true");
    return this.request;
  }

  finish(request) {
    if (this.request !== request) return;
    this.request = undefined;
    this.refresh.disabled = false;
    this.refresh.textContent = "Refresh";
    this.content.setAttribute("aria-busy", "false");
  }

  showPosts(posts, notice = "", cached = false) {
    this.posts = posts;
    this.hiddenImages.clear();
    this.filter.disabled = posts.length === 0;
    this.cacheStatus.hidden = !cached;
    if (cached && this.request) this.refresh.textContent = "Refreshing…";
    this.notice.textContent = notice;
    this.notice.hidden = !notice;
    this.render();
  }

  filteredPosts() {
    const access = this.filter.value;
    const status = this.seenFilter.value;
    if (access === "all" && status === "all") return this.posts;
    return this.posts.filter((post) => {
      if (access === "locked" && !post.locked) return false;
      if (access === "public" && (post.locked || post.is_paid)) return false;
      if (status === "all") return true;
      const key = postKey(post);
      return Boolean(key) && isPostSeen(key) === (status === "seen");
    });
  }

  updatePostControls() {
    let hasSeen = false;
    let hasUnseen = false;
    for (const post of this.posts) {
      const key = postKey(post);
      if (!key) continue;
      if (isPostSeen(key)) hasSeen = true;
      else hasUnseen = true;
      if (hasSeen && hasUnseen) break;
    }
    this.postControls.hidden = this.posts.length === 0;
    this.seenFilters.hidden = !hasSeen && !hasUnseen;
    this.seenActions.hidden = this.seenFilters.hidden;
    this.markAllSeen.disabled = !hasUnseen;
    this.markAllUnseen.disabled = !hasSeen;
  }

  markFeed(seen, button) {
    let changed = 0;
    for (const post of this.posts) {
      if (setPostSeen(postKey(post), seen)) changed++;
    }
    if (changed === 0) return;
    const hadFocus = document.activeElement === button;
    updatePostViews(this, true);
    if (hadFocus) this.seenFilter.focus({ preventScroll: true });
    this.announcement.textContent = `${changed} ${changed === 1 ? "post" : "posts"} marked ${seen ? "seen" : "unseen"}.`;
  }

  setIgnorePreview(open) {
    this.ignoreForm.hidden = !open;
    this.ignoreToggle.setAttribute("aria-expanded", String(open));
    this.ignoreToggle.textContent = open ? "Close rule preview" : "Preview ignore rule";
    this.updateIgnorePreview();
    if (open) this.ignorePattern.focus();
  }

  updateIgnorePreview() {
    const active = !this.ignoreForm.hidden && Boolean(this.ignorePattern.value.trim());
    const { rule, error } = active ? ruleInput(this.ignoreType.value, this.ignorePattern.value) : {};
    const matches = new Set();
    if (rule && !error) {
      for (const post of this.posts) {
        if (!post.title || !rule.matcher.test(post.title)) continue;
        const key = postKey(post);
        if (!isIgnored(key, matchingRule(post)) && isIgnored(key, rule)) matches.add(post);
      }
    }
    for (const [article, post] of this.cardPosts) {
      const matched = matches.has(post);
      article.classList.toggle("is-rule-match", matched);
      article.querySelector(".post-rule-match").hidden = !matched;
    }
    this.ignoreAdd.disabled = !rule || Boolean(error);
    this.ignoreSummary.parentElement.hidden = !active;
    this.ignoreSummary.textContent = error || (matches.size
      ? `${matches.size} ${matches.size === 1 ? "post" : "posts"} in this feed would be ignored.`
      : "This rule would ignore no additional posts in this feed.");
    this.ignoreList.hidden = matches.size === 0;
    this.ignoreList.replaceChildren(...Array.from(matches, (post) => {
      const item = document.createElement("li");
      item.textContent = post.title;
      if (post.creator) {
        const name = document.createElement("small");
        name.textContent = post.creator.name;
        item.append(name);
      }
      return item;
    }));
    return error ? undefined : rule;
  }

  updateCount(posts) {
    let ignoredCount = 0;
    let collapsed = 0;
    let unseenCount = 0;
    let hasStatus = false;
    for (const post of posts) {
      const key = postKey(post);
      if (key) hasStatus = true;
      if (isIgnored(key, matchingRule(post))) {
        ignoredCount++;
        if (!expandedIgnoredPosts.has(key || post)) {
          collapsed++;
          continue;
        }
      }
      if (key && !isPostSeen(key)) unseenCount++;
    }
    const shown = posts.length - collapsed;
    this.count.textContent = String(shown);
    this.count.hidden = false;
    this.unseenCount.textContent = `${unseenCount} unseen`;
    this.unseenCount.dataset.empty = String(unseenCount === 0);
    this.unseenCount.hidden = !hasStatus;
    this.ignoredCount.textContent = `${ignoredCount} ignored`;
    this.ignoredCount.hidden = ignoredCount === 0;
    const messages = [`${shown} ${shown === 1 ? "post" : "posts"} shown.`];
    if (hasStatus) messages.push(`${unseenCount} unseen.`);
    if (ignoredCount) messages.push(`${ignoredCount} ignored.`);
    this.announcement.textContent = messages.join(" ");
    this.updatePostControls();
  }

  render() {
    const posts = this.filteredPosts();
    this.updateCount(posts);
    const grouped = this.layout.value === "creators";
    this.grid.classList.toggle("is-grouped", grouped);
    let cardIndex = 0;
    this.cardPosts.clear();
    const renderCards = (items) => items.map((post) => makePostCard(post, this, ++cardIndex));
    this.grid.replaceChildren(...(grouped ? creatorGroups(posts, renderCards, this.grid.id) : renderCards(posts)));
    if (!this.ignoreForm.hidden) this.updateIgnorePreview();
    if (posts.length === 0) {
      if (this.posts.length > 0) {
        const status = this.seenFilter.value;
        const title = status === "unseen" ? "No unseen posts" : status === "seen" ? "No seen posts" : "No matching posts";
        this.showState(title, "Choose another filter to see more posts.");
      } else {
        this.showState("No posts found", this.emptyMessage);
      }
      return;
    }
    this.state.hidden = true;
    this.grid.hidden = false;
  }
}

const exploreFeed = new Feed(byId("explore-feed"), "Patreon didn’t return any posts for this creator.");
const favoritesFeed = new Feed(byId("favorites-feed"), "Patreon didn’t return any posts for your favorite creators.");
exploreFeed.refresh.addEventListener("click", () => {
  if (currentCreator) loadFeed(currentCreator.url, currentCreator.limit, true);
});
favoritesFeed.refresh.hidden = false;
favoritesFeed.refresh.addEventListener("click", () => loadFavorites(true));
favoritesFeed.layout.closest(".layout-shell").hidden = false;
favoritesFeed.layout.value = readStored(favoritesLayoutKey) === "creators" ? "creators" : "timeline";
favoritesFeed.layout.addEventListener("change", () => {
  writeSaved(favoritesLayoutKey, favoritesFeed.layout.value);
  if (favoritesFeed.posts.length > 0) favoritesFeed.render();
});
exploreFeed.showState("Your feed starts here", "Search for a creator to see their latest posts.",
  "Try LMreactions", () => selectCreator("LMreactions", limitInput.value));

function readStored(key) {
  try {
    return JSON.parse(localStorage.getItem(key));
  } catch {
    // Keep using the session state if storage is disabled.
  }
}

function readSaved(key) {
  const saved = readStored(key);
  return Array.isArray(saved) ? saved : [];
}

function writeSaved(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // The in-memory state is still usable.
  }
}

function isPostSeen(key) {
  if (sessionSeen.has(key)) return sessionSeen.get(key);
  try {
    return localStorage.getItem(seenKeyPrefix + key) === "1";
  } catch {
    return false;
  }
}

function setPostSeen(key, seen) {
  if (!key || isPostSeen(key) === seen) return false;
  try {
    if (seen) localStorage.setItem(seenKeyPrefix + key, "1");
    else localStorage.removeItem(seenKeyPrefix + key);
    sessionSeen.delete(key);
  } catch {
    sessionSeen.set(key, seen);
  }
  return true;
}

function readHistory() {
  return readSaved(historyKey).filter((entry) => entry && typeof entry.creator === "string" &&
    typeof entry.url === "string" && typeof entry.limit === "string").slice(0, 12);
}

function readIgnored() {
  const saved = readStored(ignoredKey);
  const toSet = (keys) => new Set(Array.isArray(keys) ? keys.filter((key) => typeof key === "string") : []);
  return {
    manual: toSet(Array.isArray(saved) ? saved : saved?.manual),
    exceptions: toSet(saved?.exceptions),
  };
}

function compileRule(type, pattern) {
  if ((type !== "word" && type !== "regex") || typeof pattern !== "string" || !pattern.trim()) return;
  try {
    const text = pattern.replace(/[.*+?^{}$()|[\]\\]/g, "\\$&");
    const word = "[\\p{L}\\p{M}\\p{N}\\p{Pc}]";
    const source = type === "word" ? `(?<!${word})${text}(?!${word})` : pattern;
    return { type, pattern, matcher: new RegExp(source, "iu") };
  } catch {
    // Invalid saved expressions are skipped.
  }
}

function rulePlaceholder(type) {
  return type === "word" ? "e.g. The Apothecary Diaries" : "e.g. ^Barry.*Reaction$";
}

function ruleInput(type, value) {
  const pattern = type === "word" ? value.trim() : value;
  const rule = compileRule(type, pattern);
  if (!rule) return { error: pattern.trim() ? "Enter a valid regular expression." : "Enter a word or expression." };
  if (rules.some((saved) => saved.type === type && saved.pattern === pattern)) {
    return { error: "This rule already exists." };
  }
  return { rule };
}

function readRules() {
  return readSaved(rulesKey).map((entry) => compileRule(entry?.type, entry?.pattern)).filter(Boolean);
}

function matchingRule(post) {
  if (!post.title) return;
  return rules.find((rule) => rule.matcher.test(post.title));
}

function isIgnored(key, rule) {
  return ignored.manual.has(key) || (Boolean(rule) && !ignored.exceptions.has(key));
}

function renderRules() {
  byId("rules-empty").hidden = rules.length > 0;
  rulesList.replaceChildren();
  for (const [index, rule] of rules.entries()) {
    const item = document.createElement("li");
    item.className = "rule-item";
    const kind = document.createElement("span");
    kind.className = "count";
    kind.textContent = rule.type === "word" ? "Word or phrase" : "Regex";
    const pattern = document.createElement("code");
    pattern.textContent = rule.pattern;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "secondary-button";
    remove.textContent = "Remove";
    remove.setAttribute("aria-label", `Remove rule ${rule.pattern}`);
    remove.addEventListener("click", () => {
      rules.splice(index, 1);
      saveRules("Ignore rule removed.");
      const next = rulesList.children[Math.min(index, rules.length - 1)];
      (next?.querySelector("button") ?? rulePattern).focus();
    });
    item.append(kind, pattern, remove);
    rulesList.append(item);
  }
}

function saveRules(message) {
  writeSaved(rulesKey, rules.map(({ type, pattern }) => ({ type, pattern })));
  setRuleError("");
  renderRules();
  expandedIgnoredPosts.clear();
  renderLoadedFeeds();
  byId("rules-announcement").textContent = message;
}

function renderLoadedFeeds() {
  for (const feed of [exploreFeed, favoritesFeed]) {
    if (feed.posts.length > 0) feed.render();
  }
}

function setRuleError(message) {
  ruleError.textContent = message;
  ruleError.hidden = !message;
  if (message) rulePattern.setAttribute("aria-invalid", "true");
  else rulePattern.removeAttribute("aria-invalid");
}

const creatorChannel = window.BroadcastChannel && new BroadcastChannel("kemono-creators");
let creatorQueue = Promise.resolve();

function updateCreators(change) {
  creatorQueue = creatorQueue.then(async () => {
    const warning = byId("creator-storage-error");
    try {
      const response = await fetch("/api/creators", {
        method: change ? "POST" : "GET",
        headers: { "X-Kemono": "1", "Content-Type": "application/json" },
        body: JSON.stringify(change),
        keepalive: Boolean(change && !change.migrate),
      });
      if (!response.ok) throw new Error(response.statusText);
      const state = await response.json();
      warning.hidden = true;
      if (JSON.stringify(recent) !== JSON.stringify(state.recent)) {
        recent = state.recent;
        renderHistory();
      }
      if (JSON.stringify(favorites) !== JSON.stringify(state.favorites)) {
        favorites = state.favorites;
        syncFavoriteButton();
        renderFavorites();
        if (currentView === "favorites") loadFavorites();
      }
      if (change) creatorChannel?.postMessage("changed");
      return true;
    } catch {
      warning.textContent = change
        ? "Couldn’t save creators to disk. Reload and try again."
        : "Couldn’t load creators from disk. Reload to try again.";
      warning.hidden = false;
      return false;
    }
  });
  return creatorQueue;
}

async function restoreCreators() {
  const migrate = { favorites: readFavorites(), recent: readHistory() };
  if (!migrate.favorites.length && !migrate.recent.length) return updateCreators();
  if (await updateCreators({ migrate })) {
    try {
      localStorage.removeItem(favoritesKey);
      localStorage.removeItem(historyKey);
    } catch {
      // Imports are deduplicated if browser storage cannot be cleared.
    }
  }
}

function renderHistory() {
  clearHistory.hidden = recent.length === 0;
  byId("recent-empty").hidden = recent.length > 0;
  recentList.replaceChildren();
  for (const entry of recent) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "recent-item";

    const icon = document.createElement("span");
    icon.className = "icon icon-clock";
    icon.setAttribute("aria-hidden", "true");
    const name = document.createElement("span");
    name.className = "recent-creator";
    name.textContent = entry.creator;
    const count = document.createElement("span");
    count.className = "recent-count";
    count.textContent = `${entry.limit} posts`;
    const arrow = document.createElement("span");
    arrow.className = "arrow";
    arrow.setAttribute("aria-hidden", "true");
    arrow.textContent = "→";

    item.append(icon, name, count, arrow);
    bindCreatorClick(item, entry.url, () => selectCreator(entry.creator, entry.limit));
    recentList.append(item);
  }
}

function readFavorites() {
  const saved = readSaved(favoritesKey).filter((entry) => entry && typeof entry.id === "string" &&
    typeof entry.name === "string" && typeof entry.limit === "string" && typeof entry.url === "string");
  const reserved = new Set(saved.map((entry) => entry.colorIndex).filter(validColorIndex));
  const used = new Set();
  return saved.map((entry) => {
    let colorIndex = entry.colorIndex;
    if (!validColorIndex(colorIndex) || used.has(colorIndex)) colorIndex = firstFreeColor(reserved);
    used.add(colorIndex);
    reserved.add(colorIndex);
    return { ...entry, colorIndex };
  });
}

function validColorIndex(index) {
  return Number.isSafeInteger(index) && index >= 0;
}

function firstFreeColor(used) {
  let index = 0;
  while (used.has(index)) index++;
  return index;
}

function setCreatorColor(element, creator) {
  const hue = (264 + creator.colorIndex * 137.508) % 360;
  element.style.setProperty("--creator-color", `hsl(${hue.toFixed(2)} 73% 73%)`);
}

function creatorGroups(posts, renderCards, gridId) {
  const groups = new Map();
  for (const post of posts) {
    const id = post.creator.id;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(post);
  }

  const sections = [];
  for (const [index, creator] of favorites.entries()) {
    const items = groups.get(creator.id);
    if (!items) continue;

    const fragment = byId("creator-group-template").content.cloneNode(true);
    const section = fragment.querySelector("section");
    const heading = section.querySelector("h3");
    heading.id = `${gridId}-creator-${index}`;
    heading.textContent = creator.name;
    section.setAttribute("aria-labelledby", heading.id);
    setCreatorColor(section, creator);
    section.querySelector(".creator-group-count").textContent = `${items.length} ${items.length === 1 ? "post" : "posts"}`;
    section.querySelector(".creator-group-posts").append(...renderCards(items));
    sections.push(fragment);
  }
  return sections;
}

function creatorName(profile) {
  const url = new URL(profile);
  const member = url.searchParams.get("u");
  return member ? `Patreon member ${member}` : url.pathname.split("/").at(-1);
}

function showView() {
  const labels = { favorites: "Favorites", explore: "Explore", recent: "Recent searches", "ignore-rules": "Ignore rules" };
  const hash = location.hash.slice(1);
  const view = Object.hasOwn(labels, hash) ? hash : "favorites";
  if (view === currentView) return;
  currentView = view;

  for (const name of Object.keys(labels)) byId(`${name}-view`).hidden = name !== view;
  document.title = `${labels[view]} — Kemono`;
  for (const link of navigation) {
    if (link.hash === `#${view}`) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  if (view === "favorites") loadFavorites();
}

function focusSearch() {
  if (currentView !== "explore") {
    location.hash = "explore";
    showView();
  }
  creatorInput.focus();
}

function openPawchive(event, profile, postId) {
  if (!event.ctrlKey || !profile) return false;
  event.preventDefault();
  const id = patreonUserIds.get(profile) ?? new URL(profile, location.href).searchParams.get("u");
  let destination;
  if (/^\d+$/.test(id)) {
    destination = `https://pawchive.pw/patreon/user/${id}` + (postId ? `/post/${postId}` : "");
  } else {
    const params = new URLSearchParams({ creator: profile });
    if (postId) params.set("post", postId);
    destination = `/pawchive?${params}`;
  }
  window.open(destination, "_blank", "noopener,noreferrer");
  return true;
}

function bindCreatorClick(button, url, select) {
  button.title = "Ctrl+click to open this creator on Pawchive";
  button.addEventListener("click", (event) => {
    if (!openPawchive(event, url)) select();
  });
}

const creatorProfile = byId("creator-profile");
creatorProfile.title = "Ctrl+click to open this creator on Pawchive";
creatorProfile.addEventListener("click", (event) => openPawchive(event, currentCreator?.url));

function selectCreator(creator, limit) {
  focusSearch();
  creatorInput.value = creator;
  limitInput.value = limit;
  if (!limitInput.value) limitInput.value = "10";
  loadFeed(creator, limitInput.value);
}

class FeedError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

function feedUrl(creator, limit) {
  const params = new URLSearchParams({ creator, limit });
  return `/api/posts?${params}`;
}

function campaignCacheKey(campaign_id, limit) {
  return `/api/posts?${new URLSearchParams({ campaign_id, limit })}`;
}

function isFeedData(data) {
  return typeof data?.campaign_id === "string" && typeof data.creator_url === "string" && Array.isArray(data.posts);
}

async function readFeedRecord(key) {
  if (sessionFeedCache.has(key)) return sessionFeedCache.get(key);
  try {
    const cache = await feedCache;
    const response = await cache?.match(key);
    if (response) return await response.json();
  } catch {
    // Treat an unavailable or unreadable cache entry as a miss.
  }
}

async function writeFeedRecord(key, record) {
  try {
    const cache = await feedCache;
    if (cache) {
      await cache.put(key, new Response(JSON.stringify(record)));
      sessionFeedCache.delete(key);
      return;
    }
  } catch {
    // Keep serving results in this tab when browser storage is unavailable or full.
  }
  sessionFeedCache.set(key, record);
}

async function readCachedFeed(creator, limit, campaignId) {
  if (campaignId) {
    const stored = await readFeedRecord(campaignCacheKey(campaignId, limit));
    if (isFeedData(stored?.data)) return stored.data;
  }
  const record = await readFeedRecord(feedUrl(creator, limit));
  const stored = typeof record?.canonical === "string" ? await readFeedRecord(record.canonical) : record;
  if (isFeedData(stored?.data)) return stored.data;
}

async function requestFeed(creator, limit, signal) {
  const url = feedUrl(creator, limit);
  const response = await fetch(url, { signal });
  const data = await response.json();
  if (!response.ok) throw new FeedError(data.message, response.status);
  if (!isFeedData(data)) throw new Error("Invalid feed response");
  signal.throwIfAborted();
  const canonical = campaignCacheKey(data.campaign_id, limit);
  await writeFeedRecord(canonical, { data });
  const profile = feedUrl(data.creator_url, limit);
  await writeFeedRecord(profile, { canonical });
  if (url !== profile) await writeFeedRecord(url, { canonical });
  return data;
}

function setSearchLoading(loading) {
  loadButton.disabled = loading;
  loadLabel.textContent = loading ? "Loading" : "Load posts";
  loadIcon.textContent = loading ? "" : "→";
  loadIcon.classList.toggle("spinning", loading);
}

function showExploreResults(data, creator, limit, { cached = false, recordSearch = false } = {}) {
  currentCreator = {
    id: data.campaign_id,
    name: creatorName(data.creator_url),
    url: data.creator_url,
    limit,
  };
  if (data.user_id) patreonUserIds.set(data.creator_url, data.user_id);
  creatorProfile.href = currentCreator.url;
  creatorProfile.textContent = currentCreator.name;
  syncFavoriteButton();
  byId("explore-creator").hidden = false;
  exploreFeed.refresh.hidden = false;

  if (recordSearch) {
    updateCreators({ visit: { creator, url: data.creator_url, limit } });
  }
  exploreFeed.showPosts(data.posts, "", cached);
}

async function loadFeed(creator, limit, refresh = false) {
  const request = exploreFeed.begin("Fetching the latest posts from Patreon…", { resetFilter: !refresh, keepPosts: refresh });
  if (!refresh) {
    currentCreator = undefined;
    byId("explore-creator").hidden = true;
    exploreFeed.refresh.hidden = true;
  }
  setSearchLoading(true);

  let cached;
  try {
    cached = await readCachedFeed(creator, limit);
    if (exploreFeed.request !== request) return;
    if (cached && !refresh) {
      showExploreResults(cached, creator, limit, { cached: true, recordSearch: true });
      setSearchLoading(false);
    }
    const data = await requestFeed(creator, limit, request.signal);
    if (exploreFeed.request !== request) return;
    showExploreResults(data, creator, limit, { recordSearch: !refresh && !cached });
  } catch (error) {
    if (exploreFeed.request !== request) return;
    if (cached || refresh) {
      const notice = "Couldn’t refresh this feed. Showing the previous results.";
      exploreFeed.showPosts(cached?.posts ?? exploreFeed.posts, notice, true);
      return;
    }
    const validationError = error instanceof FeedError && error.status === 400;
    const message = error instanceof FeedError ? error.message : "The local Kemono server didn’t respond. Try again.";
    exploreFeed.showState(validationError ? "Check the creator link" : "Couldn’t load posts", message,
      validationError ? "Edit search" : "Try again",
      validationError ? focusSearch : () => loadFeed(creator, limit));
  } finally {
    if (exploreFeed.request === request) {
      exploreFeed.finish(request);
      setSearchLoading(false);
    }
  }
}

function syncFavoriteButton() {
  const saved = favorites.some((entry) => entry.id === currentCreator?.id);
  favoriteButton.setAttribute("aria-pressed", String(saved));
  favoriteButton.querySelector(".icon-star").textContent = saved ? "★" : "☆";
}

function renderFavorites() {
  const empty = favorites.length === 0;
  byId("favorites-creators").hidden = empty;
  byId("favorites-feed").hidden = empty;
  byId("favorites-empty").hidden = !empty;
  favoritesList.replaceChildren();
  for (const [index, entry] of favorites.entries()) {
    const item = document.createElement("li");
    item.className = "favorite-item";
    setCreatorColor(item, entry);

    const open = document.createElement("button");
    open.type = "button";
    open.className = "favorite-open";
    open.textContent = entry.name;
    open.title = entry.name;
    bindCreatorClick(open, entry.url, () => selectCreator(entry.url, entry.limit));

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "favorite-remove";
    remove.textContent = "×";
    remove.setAttribute("aria-label", `Remove ${entry.name} from favorites`);
    remove.title = "Remove from favorites";
    remove.addEventListener("click", async () => {
      if (!await updateCreators({ remove: entry.id })) return;
      byId("favorites-announcement").textContent = `${entry.name} removed from favorites.`;
      const next = favoritesList.children[Math.min(index, favorites.length - 1)];
      (next?.querySelector(".favorite-remove") ?? byId("favorites-empty").querySelector("a")).focus();
    });

    item.append(open, remove);
    favoritesList.append(item);
  }
}

async function loadFavorites(refresh = false) {
  if (favorites.length === 0) {
    favoritesFeed.request?.abort();
    favoritesFeed.finish(favoritesFeed.request);
    favoritesFeed.posts = [];
    favoritesFeed.hiddenImages.clear();
    favoritesFeed.grid.replaceChildren();
    favoritesFeed.cardPosts.clear();
    favoritesFeed.setIgnorePreview(false);
    return;
  }

  const saved = favorites;
  const keepPosts = refresh && favoritesFeed.posts.length > 0;
  const request = favoritesFeed.begin("Fetching posts from your favorite creators…", { keepPosts });
  try {
    const sources = await Promise.all(saved.map(async (creator) => {
      const data = await readCachedFeed(creator.url, creator.limit, creator.id);
      return { creator, data, cached: Boolean(data), failed: false };
    }));
    if (favoritesFeed.request !== request) return;

    if (!keepPosts && sources.some((source) => source.cached)) showFavoriteResults(sources);

    await Promise.all(sources.map(async (source) => {
      try {
        const { creator } = source;
        source.data = await requestFeed(creator.url, creator.limit, request.signal);
        source.cached = false;
      } catch {
        source.failed = true;
      }
    }));
    if (favoritesFeed.request === request) showFavoriteResults(sources);
  } finally {
    favoritesFeed.finish(request);
  }
}

function showFavoriteResults(sources) {
  const posts = [];
  const missing = [];
  const stale = [];
  const seen = new Set();
  for (const { creator, data, failed } of sources) {
    if (failed) (data ? stale : missing).push(creator.name);
    if (!data) continue;
    if (data.user_id) patreonUserIds.set(creator.url, data.user_id);
    for (const post of data.posts) {
      const key = postKey(post);
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      posts.push({ ...post, creator });
    }
  }

  if (missing.length === sources.length) {
    if (favoritesFeed.posts.length > 0) {
      favoritesFeed.showPosts(favoritesFeed.posts, "Couldn’t refresh Favorites. Showing the previous results.", true);
      return;
    }
    favoritesFeed.showState("Couldn’t load favorite posts", "Try fetching posts from your favorite creators again.",
      "Try again", () => loadFavorites(true));
  } else {
    posts.sort((a, b) => (Date.parse(b.published_at) || -Infinity) - (Date.parse(a.published_at) || -Infinity));
    const notices = [];
    if (missing.length) notices.push(`Couldn’t load posts from ${missing.join(", ")}.`);
    if (stale.length) notices.push(`Couldn’t refresh ${stale.join(", ")}. Showing cached posts.`);
    favoritesFeed.showPosts(posts, notices.join(" "), sources.some((source) => source.cached));
  }
}

function updatePostViews(feed, refilter = false) {
  if (refilter) feed.render();
  else {
    feed.updateCount(feed.filteredPosts());
    if (!feed.ignoreForm.hidden) feed.updateIgnorePreview();
  }
  const other = feed === exploreFeed ? favoritesFeed : exploreFeed;
  if (other.posts.length > 0) other.render();
}

function postImageUrl(value) {
  if (typeof value !== "string" || !value.trim()) return;
  try {
    const url = new URL(value, "https://www.patreon.com/");
    if (url.protocol !== "https:" || url.port || url.username || url.password) return;
    if (["patreon.com", "www.patreon.com", "image.mux.com"].includes(url.hostname) ||
      url.hostname.endsWith(".patreonusercontent.com")) return url.href;
  } catch {
    // An invalid image URL leaves the preview control hidden.
  }
}

function bindPostImage(card, feed, post, title, position) {
  const url = postImageUrl(post.image_url);
  if (!url) return;

  const button = card.querySelector(".toggle-image");
  const panel = card.querySelector(".post-image");
  const image = panel.querySelector("img");
  const status = panel.querySelector(".post-image-status");
  panel.id = `${feed.grid.id}-image-${position}`;
  button.setAttribute("aria-controls", panel.id);
  image.alt = `Image preview for ${title}`;
  let failed = false;

  image.addEventListener("load", () => {
    image.classList.add("is-loaded");
    image.removeAttribute("aria-hidden");
    status.hidden = true;
  });
  image.addEventListener("error", () => {
    failed = true;
    image.classList.remove("is-loaded");
    image.setAttribute("aria-hidden", "true");
    status.textContent = "Image preview unavailable.";
    status.hidden = false;
  });

  function syncImage(collapsed) {
    const open = !collapsed && !feed.hiddenImages.has(post);
    button.hidden = collapsed;
    button.textContent = open ? "Hide image" : "Show image";
    button.setAttribute("aria-label", `${button.textContent} for ${title}`);
    button.setAttribute("aria-expanded", String(open));
    panel.hidden = !open;

    if (open && (!image.hasAttribute("src") || failed)) {
      if (failed) image.removeAttribute("src");
      failed = false;
      status.textContent = "Loading image…";
      status.hidden = false;
      image.src = url;
    }
  }

  button.addEventListener("click", () => {
    if (feed.hiddenImages.has(post)) feed.hiddenImages.delete(post);
    else feed.hiddenImages.add(post);
    syncImage(false);
  });
  return syncImage;
}

function makePostCard(post, feed, cardIndex) {
  const card = byId("post-template").content.cloneNode(true);
  const article = card.querySelector("article");
  feed.cardPosts.set(article, post);
  const title = post.title?.trim() || "Untitled post";
  let postHeading = card.querySelector("h3");
  if (feed.layout.value === "creators") {
    const heading = document.createElement("h4");
    postHeading.replaceWith(heading);
    postHeading = heading;
  }
  postHeading.textContent = title;

  const author = card.querySelector(".post-author");
  if (post.creator) {
    author.textContent = post.creator.name;
    article.dataset.creatorId = post.creator.id;
    setCreatorColor(article, post.creator);
  }

  const typeNames = {
    video: "Video", video_embed: "Video", video_external_file: "Video",
    audio: "Audio", audio_file: "Audio", audio_embed: "Audio",
    image: "Image", image_file: "Image", image_embed: "Image",
    text: "Text", poll: "Poll", link: "Link", livestream: "Livestream",
  };
  const typeLabel = Object.hasOwn(typeNames, post.post_type) ?
    typeNames[post.post_type] : "Patreon post";
  const type = card.querySelector(".post-type");

  const time = card.querySelector("time");
  const date = post.published_at?.slice(0, 10);
  const hasDate = date && Number.isFinite(Date.parse(date));
  if (hasDate) {
    time.dateTime = date;
    time.textContent = dateFormatter.format(new Date(date));
  }

  const preview = card.querySelector(".post-preview");
  if (post.preview) {
    // Parse entities in a text-only context and insert the result as text.
    entityDecoder.innerHTML = post.preview.replaceAll("<", "&lt;");
    preview.textContent = entityDecoder.textContent;
  }

  const access = card.querySelector(".post-access");
  access.dataset.state = post.locked ? "locked" : post.is_paid ? "paid" : "public";
  access.textContent = post.locked ? "Locked" : post.is_paid ? "Paid" : "Public";

  const link = card.querySelector("a");
  const url = postLink(post);
  if (url) link.href = url;
  const key = postKey(post, url);
  const revealKey = key || post;
  const rule = matchingRule(post);
  const reason = card.querySelector(".post-ignore-reason");
  const ignoreButton = card.querySelector(".ignore-post");
  const toggleButton = card.querySelector(".toggle-ignored");
  const seenStatus = card.querySelector(".post-seen-status");
  const seenButton = card.querySelector(".toggle-seen");
  const syncImage = bindPostImage(card, feed, post, title, cardIndex);

  function syncSeen() {
    if (!key) return;
    const seen = isPostSeen(key);
    article.classList.toggle("is-unseen", !seen);
    seenStatus.dataset.state = seen ? "seen" : "unseen";
    seenStatus.textContent = seen ? "Seen" : "Unseen";
    seenButton.textContent = seen ? "Mark unseen" : "Mark seen";
    seenButton.setAttribute("aria-label", `${seenButton.textContent} · ${title}`);
  }

  function applySeenChange(restoreFocus) {
    const refilter = feed.seenFilter.value !== "all";
    const selector = ".toggle-seen:not([hidden])";
    const index = refilter && restoreFocus ? [...feed.grid.querySelectorAll(selector)].indexOf(seenButton) : -1;
    syncSeen();
    updatePostViews(feed, refilter);
    if (index >= 0) {
      const buttons = feed.grid.querySelectorAll(selector);
      (buttons[Math.min(index, buttons.length - 1)] ?? feed.seenFilter).focus({ preventScroll: true });
    }
  }

  function markOpened(event) {
    if (!event.defaultPrevented && setPostSeen(key, true)) {
      // Let the browser open the link before a filter can remove it.
      setTimeout(() => {
        if (article.isConnected) applySeenChange(false);
      }, 0);
    }
  }

  seenButton.addEventListener("click", () => {
    if (setPostSeen(key, !isPostSeen(key))) applySeenChange(document.activeElement === seenButton);
  });
  const profile = post.creator?.url ?? currentCreator?.url;
  const postId = /^\d+$/.test(post.id) ? post.id : url.match(/\/posts\/(?:[^/?#]*-)?(\d+)\/?(?:[?#]|$)/)?.[1];
  if (postId) link.title = "Ctrl+click to open this post on Pawchive";
  link.addEventListener("click", (event) => {
    markOpened(event);
    if (postId) openPawchive(event, profile, postId);
  });
  link.addEventListener("auxclick", (event) => {
    if (event.button === 1) markOpened(event);
  });

  function syncIgnored() {
    const hiddenByIgnore = isIgnored(key, rule);
    const expanded = hiddenByIgnore && expandedIgnoredPosts.has(revealKey);
    const collapsed = hiddenByIgnore && !expanded;

    article.classList.toggle("is-ignored", hiddenByIgnore);
    article.classList.toggle("is-collapsed", collapsed);
    if (collapsed) type.textContent = "Ignored";
    else type.textContent = hiddenByIgnore ? `Ignored · ${typeLabel}` : typeLabel;
    postHeading.hidden = collapsed;
    author.hidden = collapsed || !post.creator;
    time.hidden = collapsed || !hasDate;
    seenStatus.hidden = collapsed || !key;
    seenButton.hidden = collapsed || !key;
    reason.hidden = collapsed || !hiddenByIgnore || !rule;
    if (rule) reason.textContent = `Matched rule “${rule.pattern}”`;
    preview.hidden = collapsed || !post.preview;
    access.hidden = collapsed;
    link.hidden = collapsed || !url;
    ignoreButton.hidden = collapsed || !key;
    ignoreButton.textContent = hiddenByIgnore ? "Unignore" : "Ignore";
    ignoreButton.setAttribute("aria-label", `${ignoreButton.textContent} ${title}`);
    toggleButton.hidden = !hiddenByIgnore;
    toggleButton.textContent = expanded ? "Hide post" : "Show post";
    toggleButton.setAttribute("aria-label", `${expanded ? "Hide" : "Show"} ignored post ${title}`);
    toggleButton.setAttribute("aria-expanded", String(expanded));
    syncImage?.(collapsed);
  }

  ignoreButton.addEventListener("click", () => {
    const hadFocus = document.activeElement === ignoreButton;
    if (isIgnored(key, rule)) {
      ignored.manual.delete(key);
      if (rule) ignored.exceptions.add(key);
    } else {
      ignored.manual.add(key);
      ignored.exceptions.delete(key);
    }
    expandedIgnoredPosts.delete(revealKey);
    writeSaved(ignoredKey, { manual: [...ignored.manual], exceptions: [...ignored.exceptions] });
    syncIgnored();
    if (hadFocus && ignoreButton.hidden && !toggleButton.hidden) toggleButton.focus({ preventScroll: true });
    updatePostViews(feed);
  });
  toggleButton.addEventListener("click", () => {
    if (expandedIgnoredPosts.has(revealKey)) expandedIgnoredPosts.delete(revealKey);
    else expandedIgnoredPosts.add(revealKey);
    syncIgnored();
    updatePostViews(feed);
  });
  syncIgnored();
  syncSeen();
  return card;
}

function postLink(post) {
  if (post.url) {
    try {
      const url = new URL(post.url, "https://www.patreon.com/");
      if (url.protocol === "https:" && !url.username && !url.password &&
        !url.port && ["www.patreon.com", "patreon.com"].includes(url.hostname)) return url.href;
    } catch {
      // Fall back to the post ID.
    }
  }
  return /^\d+$/.test(post.id ?? "") ? `https://www.patreon.com/posts/${post.id}` : "";
}

function postKey(post, url = postLink(post)) {
  if (typeof post.id === "string" && post.id) return `id:${post.id}`;
  if (!url) return "";
  const path = new URL(url).pathname.replace(/\/+$/, "");
  const id = /(?:\/|-)(\d+)$/.exec(path)?.[1];
  return id ? `id:${id}` : `path:${path}`;
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  const creator = creatorInput.value.trim();
  if (!creator) {
    creatorInput.value = "";
    creatorInput.reportValidity();
    return;
  }
  loadFeed(creator, limitInput.value);
});
rulePattern.addEventListener("input", () => setRuleError(""));
ruleType.addEventListener("change", () => {
  setRuleError("");
  rulePattern.placeholder = rulePlaceholder(ruleType.value);
});
ruleForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const { rule, error } = ruleInput(ruleType.value, rulePattern.value);
  if (error) {
    setRuleError(error);
    rulePattern.focus();
    return;
  }
  rules.push(rule);
  rulePattern.value = "";
  rulePattern.focus();
  saveRules("Ignore rule added.");
});
favoriteButton.addEventListener("click", async () => {
  if (!currentCreator) return;
  const { id, name } = currentCreator;
  const saved = favorites.some((entry) => entry.id === id);
  const used = new Set(favorites.map((entry) => entry.colorIndex));
  const change = saved ? { remove: id } : { add: { ...currentCreator, colorIndex: firstFreeColor(used) } };
  if (await updateCreators(change)) {
    byId("favorites-announcement").textContent = saved ? `${name} removed from favorites.` : `${name} added to favorites.`;
  }
});
clearHistory.addEventListener("click", async () => {
  if (!await updateCreators({ clear: true })) return;
  byId("recent-empty").querySelector("a").focus();
  byId("history-announcement").textContent = "Recent searches cleared.";
});
document.querySelector(".skip-link").addEventListener("click", (event) => {
  event.preventDefault();
  byId("main").focus();
});
window.addEventListener("hashchange", showView);
window.addEventListener("storage", (event) => {
  if (event.storageArea !== localStorage) return;
  const seenChanged = event.key?.startsWith(seenKeyPrefix);
  if (seenChanged) sessionSeen.delete(event.key.slice(seenKeyPrefix.length));
  if (event.key === null) sessionSeen.clear();
  if (event.key === ignoredKey || event.key === null) {
    ignored = readIgnored();
  }
  if (event.key === rulesKey || event.key === null) {
    rules = readRules();
    renderRules();
  }
  const ignoresChanged = event.key === ignoredKey || event.key === rulesKey || event.key === null;
  if (ignoresChanged) {
    expandedIgnoredPosts.clear();
  }
  if (ignoresChanged) renderLoadedFeeds();
  else if (seenChanged && seenRenderFrame === undefined) {
    seenRenderFrame = requestAnimationFrame(() => {
      seenRenderFrame = undefined;
      renderLoadedFeeds();
    });
  }
  if (event.key === favoritesLayoutKey || event.key === null) {
    favoritesFeed.layout.value = readStored(favoritesLayoutKey) === "creators" ? "creators" : "timeline";
    if (favoritesFeed.posts.length > 0) favoritesFeed.render();
  }
});
document.addEventListener("keydown", (event) => {
  if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey) return;
  const editing = event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable]");
  const shortcut = event.key.toLowerCase() === "k" && (event.ctrlKey || event.metaKey);
  if (shortcut || (event.key === "/" && !editing && !event.ctrlKey && !event.metaKey)) {
    event.preventDefault();
    focusSearch();
  }
});

renderHistory();
renderFavorites();
renderRules();
creatorChannel?.addEventListener("message", () => updateCreators());
restoreCreators().then(showView);
