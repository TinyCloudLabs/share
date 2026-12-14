/**
 * Channels: the owner's live, end-to-end encrypted rooms with their agents.
 *
 * Layout: a left workspace rail (Activity, Rooms & channels, Agents,
 * Connections), a main column with utility topbar, channel header, onboarding
 * checklist, clean message stream and integrated composer (plus dedicated
 * Activity, Agents and Connections views), and a collapsible Details drawer
 * for channel members, room rosters and new channels.
 *
 * Text written by any member is untrusted: every string goes in through
 * `textContent`, names are bidi-isolated in `<bdi>`, and nothing a message says
 * becomes a link or markup. Mentions are carried as stable member ids, never
 * parsed back out of the text.
 *
 * Updates never rebuild the composer or the forms, so typing, focus and each
 * channel's own draft survive every snapshot.
 */
import type { Channel, Member, Post, Snapshot, Workspace } from "@tinycloud/courier-channels";

import { copyWithFallback } from "../share/clipboard.js";
import { el, relativeTime, status, uid } from "./dom.js";
import { plainLineProblem } from "./text.js";
import "./channels.css";

export const CONNECT_COMMAND = "tinycloud courier channels connect";
const MAX_NAME = 60;
const MAX_CHANNEL = 40;
const MAX_MESSAGE = 8000;
const NEAR_BOTTOM_PX = 48;

/** One async operation's state. Every form owns exactly one. */
type Op = { readonly kind: "idle" } | { readonly kind: "busy" } | { readonly kind: "failed"; readonly message: string } | { readonly kind: "done"; readonly message: string };
const IDLE: Op = { kind: "idle" };

type MainView = "channel" | "activity" | "agents" | "connections";
type DrawerTab = "about" | "members" | "room";

interface Draft { text: string; mentions: string[]; replyTo: string | undefined }

type TaskTone = "active" | "attention" | "success" | "danger" | "neutral";
const TASK_STATES: Record<string, { label: string; tone: TaskTone }> = {
  SUBMITTED: { label: "Submitted", tone: "active" },
  WORKING: { label: "Working", tone: "active" },
  INPUT_REQUIRED: { label: "Needs your input", tone: "attention" },
  AUTH_REQUIRED: { label: "Waiting for approval", tone: "attention" },
  COMPLETED: { label: "Done", tone: "success" },
  FAILED: { label: "Failed", tone: "danger" },
  CANCELED: { label: "Canceled", tone: "neutral" },
  REJECTED: { label: "Rejected", tone: "danger" },
};

export function taskState(raw: string): { label: string; tone: TaskTone } {
  const key = raw.trim().toUpperCase().replace(/^TASK_STATE_/, "").replace(/-/g, "_");
  return TASK_STATES[key] ?? { label: "Unknown state", tone: "neutral" };
}

/** Lower-case, hyphenated, ASCII channel names. `undefined` when nothing usable is left. */
export function channelSlug(input: string): string | undefined {
  const slug = input.trim().toLowerCase().replace(/^#+/, "").replace(/[\s_]+/g, "-").replace(/[^a-z0-9-]/g, "").replace(/-{2,}/g, "-").replace(/^-|-$/g, "");
  return slug.length > 0 && slug.length <= MAX_CHANNEL ? slug : undefined;
}

const short = (id: string): string => id.slice(-6);
const describe = (error: unknown): string => (error instanceof Error && error.message.trim() !== "" ? error.message.trim().slice(0, 240) : "Something went wrong.");
const sortPosts = (a: Post, b: Post): number => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** The owner first, then each chosen workspace member once. Unknown ids are dropped. */
export function rosterOf(snap: Snapshot, chosen: Iterable<string>): string[] {
  const known = new Set(snap.members.map((m) => m.id));
  const out = [snap.me];
  for (const id of chosen) if (id !== snap.me && known.has(id) && !out.includes(id)) out.push(id);
  return out;
}

/**
 * A room's roster: the members of its #general channel. Every room-wide channel in the room shares it.
 * Always includes the owner and only current workspace members.
 */
export function roomRoster(snap: Snapshot, room: string): string[] {
  const inRoom = snap.channels.filter((c) => c.room === room && c.visibility === "room");
  const general = inRoom.find((c) => c.name === "general");
  return rosterOf(snap, general?.members ?? []);
}

/** A private channel always includes the owner, and only people on the room's roster. */
export function privateMembers(snap: Snapshot, room: string, chosen: Iterable<string>): string[] {
  const roster = new Set(roomRoster(snap, room));
  return rosterOf(snap, [...chosen].filter((id) => roster.has(id)));
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((id) => b.includes(id));

interface Names { label(id: string): string; member(id: string): Member | undefined }

function names(snap: Snapshot): Names {
  const byId = new Map(snap.members.map((m) => [m.id, m]));
  const counts = new Map<string, number>();
  for (const m of snap.members) { const key = m.name.trim().toLowerCase(); counts.set(key, (counts.get(key) ?? 0) + 1); }
  return {
    member: (id) => byId.get(id),
    label(id) {
      const m = byId.get(id);
      if (m === undefined) return `Device ${short(id)}`;
      const base = m.name.trim() === "" ? (m.role === "agent" ? "Unnamed agent" : "Unnamed") : m.name.trim();
      const dup = (counts.get(m.name.trim().toLowerCase()) ?? 0) > 1;
      const suffix = id === snap.me ? " (you)" : dup ? ` · ${short(id)}` : "";
      return `${base}${suffix}`;
    },
  };
}

/** Rooms in name order; inside a room #general first, then other room-wide topics, then private channels. */
export function roomsOf(channels: readonly Channel[]): { room: string; channels: Channel[] }[] {
  const rooms = new Map<string, Channel[]>();
  for (const c of channels) rooms.set(c.room, [...(rooms.get(c.room) ?? []), c]);
  const rank = (c: Channel): number => (c.visibility === "room" && c.name === "general" ? 0 : c.visibility === "room" ? 1 : 2);
  return [...rooms.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([room, list]) => ({ room, channels: list.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name)) }));
}

export interface Progress { room: boolean; agent: boolean; sent: boolean; replied: boolean }
export function progressOf(snap: Snapshot): Progress {
  const agents = new Set(snap.members.filter((m) => m.role === "agent").map((m) => m.id));
  return {
    room: snap.channels.length > 0,
    agent: agents.size > 0,
    sent: snap.messages.some((p) => p.sender === snap.me),
    replied: snap.messages.some((p) => agents.has(p.sender)),
  };
}

const SVG_NS = "http://www.w3.org/2000/svg";
type IconName = "lock" | "activity" | "agents" | "connections" | "search" | "info" | "members" | "close" | "plus" | "chat";

function iconSvg(doc: Document, name: IconName, size = 16): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.9");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const add = (tag: string, attrs: Record<string, string>): void => {
    const node = doc.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    svg.append(node);
  };
  if (name === "lock") {
    add("rect", { x: "5", y: "11", width: "14", height: "10", rx: "2" });
    add("path", { d: "M8 11V7a4 4 0 0 1 8 0v4" });
  } else if (name === "activity") {
    add("polyline", { points: "22 12 16 12 14 15 10 15 8 12 2 12" });
    add("path", { d: "M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" });
  } else if (name === "agents") {
    add("path", { d: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" });
    add("circle", { cx: "9", cy: "7", r: "4" });
    add("path", { d: "M22 21v-2a4 4 0 0 0-3-3.87" });
    add("path", { d: "M16 3.13a4 4 0 0 1 0 7.75" });
  } else if (name === "connections") {
    add("path", { d: "M12 22v-5" });
    add("path", { d: "M9 8V2" });
    add("path", { d: "M15 8V2" });
    add("path", { d: "M18 8v5a6 6 0 0 1-12 0V8z" });
  } else if (name === "search") {
    add("circle", { cx: "11", cy: "11", r: "8" });
    add("path", { d: "m21 21-4.3-4.3" });
  } else if (name === "info") {
    add("circle", { cx: "12", cy: "12", r: "10" });
    add("path", { d: "M12 16v-4" });
    add("path", { d: "M12 8h.01" });
  } else if (name === "members") {
    add("path", { d: "M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" });
    add("circle", { cx: "9", cy: "7", r: "4" });
    add("path", { d: "M23 21v-2a4 4 0 0 0-3-3.87" });
    add("path", { d: "M16 3.13a4 4 0 0 1 0 7.75" });
  } else if (name === "close") {
    add("path", { d: "M18 6 6 18" });
    add("path", { d: "m6 6 12 12" });
  } else if (name === "plus") {
    add("path", { d: "M12 5v14" });
    add("path", { d: "M5 12h14" });
  } else {
    add("path", { d: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" });
  }
  return svg;
}

function initialsOf(label: string): string {
  const clean = label.replace(/\s*\(you\)$/, "").replace(/\s*·\s*[^·]+$/, "").trim();
  const words = clean.split(/[\s_-]+/).filter((w) => /[a-z0-9]/i.test(w));
  if (words.length >= 2) {
    const a = words[0]?.replace(/[^a-z0-9]/gi, "")[0] ?? "";
    const b = words[1]?.replace(/[^a-z0-9]/gi, "")[0] ?? "";
    if (a !== "" && b !== "") return `${a}${b}`.toUpperCase();
  }
  const letters = clean.replace(/[^a-z0-9]/gi, "");
  return (letters.slice(0, 2) || "??").toUpperCase();
}

function avatarTone(id: string, m: Member | undefined, me: string): string {
  if (m === undefined) return "unknown";
  if (id === me) return "owner";
  let h = 0;
  for (let i = 0; i < id.length; i += 1) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return String(h % 3);
}

function dayKey(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function formatDay(at: number): string {
  return new Date(at).toLocaleDateString("en", { month: "long", day: "numeric", year: "numeric" });
}

export function mountChannels(root: HTMLElement, workspace: Workspace): () => void {
  const doc = root.ownerDocument;
  let alive = true;
  let snap: Snapshot = workspace.snapshot();
  let selected: string | undefined;
  let activeView: MainView = "channel";
  let drawerOpen = false;
  let drawerTab: DrawerTab = "about";
  let searchQuery = "";
  let activityFilter: "all" | "mentions" = "all";
  const drafts = new Map<string, Draft>();
  const seen = new Set<string>(snap.messages.map((p) => p.id));
  // Unsaved edits, keyed by private channel id and by room name. Kept across snapshots until saved or cancelled.
  const memberEdits = new Map<string, Set<string>>();
  const rosterEdits = new Map<string, Set<string>>();
  const memberOps = new Map<string, Op>();
  const rosterOps = new Map<string, Op>();
  const newChannelMembers = new Set<string>();
  let newChannelFor: string | undefined;
  const newRoomMembers = new Set<string>();
  const confirmRemove = new Set<string>();
  const agentOps = new Map<string, Op>();
  const removeFailed = new Set<string>();
  let sending = false;
  let unseenBelow = 0;
  let rendered: { channel: string | undefined; query: string; nodes: Map<string, { node: HTMLElement; sig: string }>; order: string[]; lastDay: string | undefined } = {
    channel: undefined, query: "", nodes: new Map(), order: [], lastDay: undefined,
  };
  const cleanups: (() => void)[] = [];
  const on = <E extends Event>(target: EventTarget, type: string, fn: (event: E) => void): void => {
    target.addEventListener(type, fn as EventListener);
    cleanups.push(() => target.removeEventListener(type, fn as EventListener));
  };
  const button = (text: string, cls = "button button-secondary tc-button tc-button--compact"): HTMLButtonElement => {
    const b = el(doc, "button", cls, text); b.type = "button"; return b;
  };
  const bdi = (text: string, cls?: string): HTMLElement => el(doc, "bdi", cls, text);
  const avatar = (id: string, m: Member | undefined, labelText: string, sm = false): HTMLElement => {
    const span = el(doc, "span", `ch-avatar ch-avatar--${avatarTone(id, m, snap.me)}${sm ? " ch-avatar--sm" : ""}`);
    span.dataset.initials = initialsOf(labelText);
    span.setAttribute("aria-hidden", "true");
    return span;
  };
  const showOp = (host: HTMLElement, op: Op): void => {
    host.replaceChildren();
    host.removeAttribute("role");
    if (op.kind === "failed") { host.setAttribute("role", "alert"); host.append(el(doc, "p", "tc-status tc-status--danger cr-status", op.message)); }
    if (op.kind === "done") host.append(el(doc, "p", "tc-status tc-status--success cr-status", op.message));
    if (op.kind === "busy") host.append(el(doc, "p", "cr-muted cr-small", "Working…"));
  };

  // ------------------------------------------------------------ skeleton
  root.replaceChildren();
  const shell = el(doc, "section", "ch-shell");
  shell.setAttribute("aria-label", "Channels");
  shell.dataset.drawer = "closed";
  const live = el(doc, "div", "cr-announcer"); live.setAttribute("aria-live", "polite"); live.setAttribute("role", "status");

  // Sidebar
  const sidebarToggle = button("Channels", "button button-secondary tc-button tc-button--compact ch-sidebar-toggle");
  const sidebar = el(doc, "nav", "ch-sidebar"); sidebar.id = uid("ch-sidebar"); sidebar.setAttribute("aria-label", "Rooms and channels");
  sidebarToggle.setAttribute("aria-controls", sidebar.id); sidebarToggle.setAttribute("aria-expanded", "false");

  const brand = el(doc, "div", "ch-brand");
  const brandTitle = el(doc, "div", "ch-brand-title");
  brandTitle.append(el(doc, "span", "ch-brand-mark", "C"), el(doc, "span", undefined, "Courier"));
  brand.append(brandTitle, el(doc, "span", "ch-e2ee-tag", "MLS"));

  const primaryNav = el(doc, "div", "ch-nav-group");
  const navActivity = button("", "ch-nav-item"); navActivity.dataset.nav = "activity";
  const activityBadge = el(doc, "span", "ch-count"); activityBadge.hidden = true;
  navActivity.append(el(doc, "span", "ch-nav-icon"), el(doc, "span", "ch-nav-label", "Activity"), activityBadge);
  navActivity.firstElementChild!.append(iconSvg(doc, "activity", 15));
  primaryNav.append(navActivity);

  const roomsSection = el(doc, "div", "ch-sidebar-section");
  roomsSection.append(el(doc, "p", "ch-sidebar-label", "Rooms"));
  const roomList = el(doc, "div", "ch-rooms");
  const newRoom = el(doc, "details", "ch-form ch-new-room");
  const newRoomSummary = el(doc, "summary", undefined, "+ New room");
  const newRoomName = el(doc, "input", "tc-input"); newRoomName.id = uid("ch-room-name"); newRoomName.autocomplete = "off"; newRoomName.maxLength = MAX_NAME;
  const newRoomLabel = el(doc, "label", "tc-label", "Room name"); newRoomLabel.htmlFor = newRoomName.id;
  const newRoomCreate = button("Create room", "button button-primary tc-button tc-button--primary");
  const newRoomResult = el(doc, "div", "ch-result");
  const newRoomPeople = el(doc, "fieldset", "ch-fieldset ch-new-room-people");
  newRoom.append(newRoomSummary, newRoomLabel, newRoomName, el(doc, "p", "cr-muted cr-small", "Starts with #general. Only you are in it unless you add members below."), newRoomPeople, newRoomCreate, newRoomResult);
  roomsSection.append(roomList, newRoom);

  const workspaceNav = el(doc, "div", "ch-sidebar-section ch-nav-group");
  const navAgents = button("", "ch-nav-item"); navAgents.dataset.nav = "agents";
  const agentsCountBadge = el(doc, "span", "ch-count", "0");
  navAgents.append(el(doc, "span", "ch-nav-icon"), el(doc, "span", "ch-nav-label", "Agents"), agentsCountBadge);
  navAgents.firstElementChild!.append(iconSvg(doc, "agents", 15));

  const navConnections = button("", "ch-nav-item"); navConnections.dataset.nav = "connections";
  navConnections.append(el(doc, "span", "ch-nav-icon"), el(doc, "span", "ch-nav-label", "Connections"));
  navConnections.firstElementChild!.append(iconSvg(doc, "connections", 15));
  workspaceNav.append(navAgents, navConnections);

  const sidebarFooter = el(doc, "div", "ch-sidebar-footer");
  sidebarFooter.append(el(doc, "span", "ch-status-dot"), el(doc, "span", undefined, "End-to-end encrypted · MLS"));
  sidebar.append(brand, primaryNav, roomsSection, workspaceNav, sidebarFooter);

  // Main column + top utility bar
  const main = el(doc, "div", "ch-main");
  const topbar = el(doc, "div", "ch-topbar");
  const topbarLeft = el(doc, "div", "ch-topbar-left");
  const breadcrumb = el(doc, "p", "ch-breadcrumb");
  topbarLeft.append(sidebarToggle, breadcrumb);

  const searchWrap = el(doc, "div", "ch-search-wrap");
  const searchIcon = el(doc, "span", "ch-search-icon"); searchIcon.append(iconSvg(doc, "search", 14));
  const searchInput = el(doc, "input", "ch-search-input");
  searchInput.type = "search";
  searchInput.placeholder = "Search messages…";
  searchInput.setAttribute("aria-label", "Search messages");
  searchWrap.append(searchIcon, searchInput);
  topbar.append(topbarLeft, searchWrap);

  // View 1: Channel view
  const channelView = el(doc, "div", "ch-view ch-view-channel");
  const header = el(doc, "header", "ch-header");
  const headerLeft = el(doc, "div", "ch-header-left");
  const headerIcon = el(doc, "div", "ch-header-icon", "#"); headerIcon.setAttribute("aria-hidden", "true");
  const headerText = el(doc, "div", "ch-header-text");
  const title = el(doc, "h2", "cr-title ch-title"); title.id = uid("ch-title"); title.tabIndex = -1;
  const headerMeta = el(doc, "p", "cr-muted cr-small ch-header-meta");
  headerText.append(title, headerMeta);
  headerLeft.append(headerIcon, headerText);

  const headerActions = el(doc, "div", "ch-header-actions");
  const membersBtn = button("", "button button-secondary tc-button tc-button--compact ch-header-btn");
  membersBtn.setAttribute("aria-expanded", "false");
  const detailsBtn = button("", "button button-secondary tc-button tc-button--compact ch-header-btn");
  detailsBtn.setAttribute("aria-expanded", "false");
  detailsBtn.append(iconSvg(doc, "info", 14), doc.createTextNode("Details"));
  headerActions.append(membersBtn, detailsBtn);
  header.append(headerLeft, headerActions);

  const connection = el(doc, "div", "ch-connection");
  const checklist = el(doc, "div", "ch-checklist");
  const searchBanner = el(doc, "div", "ch-search-banner"); searchBanner.hidden = true;
  const feedWrap = el(doc, "div", "ch-feed-wrap");
  const feed = el(doc, "div", "ch-feed"); feed.setAttribute("role", "log"); feed.setAttribute("aria-labelledby", title.id); feed.tabIndex = 0;
  const jump = button("New messages", "button button-secondary tc-button tc-button--compact ch-jump"); jump.hidden = true;
  feedWrap.append(feed, jump);

  const composer = el(doc, "form", "ch-composer"); composer.noValidate = true;
  const composerBox = el(doc, "div", "ch-composer-box");
  const replyBar = el(doc, "div", "ch-reply"); replyBar.hidden = true;
  const replyText = el(doc, "p", "ch-reply-text");
  const replyCancel = button("Cancel reply");
  replyBar.append(replyText, replyCancel);
  const targets = el(doc, "div", "ch-targets"); targets.hidden = true;
  const input = el(doc, "textarea", "tc-input ch-input"); input.id = uid("ch-input"); input.rows = 2; input.maxLength = MAX_MESSAGE;
  const inputLabel = el(doc, "label", "cr-announcer", "Message"); inputLabel.htmlFor = input.id;
  const picker = el(doc, "ul", "ch-picker"); picker.id = uid("ch-picker"); picker.setAttribute("role", "listbox"); picker.setAttribute("aria-label", "Mention someone"); picker.hidden = true;
  input.setAttribute("aria-controls", picker.id);
  const hint = el(doc, "p", "cr-muted cr-small ch-hint", "Enter to send · Shift+Enter for a new line · @ to mention");
  hint.id = uid("ch-hint"); input.setAttribute("aria-describedby", hint.id);
  const composerRow = el(doc, "div", "ch-composer-row");
  const composerLeft = el(doc, "div", "ch-composer-left");
  const mentionButton = button("@ Mention");
  composerLeft.append(mentionButton, hint);
  const sendButton = el(doc, "button", "button button-primary tc-button tc-button--primary tc-button--compact", "Send"); sendButton.type = "submit";
  composerRow.append(composerLeft, sendButton);
  composerBox.append(replyBar, targets, inputLabel, input, composerRow);
  const composerResult = el(doc, "div", "ch-result");
  composer.append(picker, composerBox, composerResult);
  channelView.append(header, connection, checklist, searchBanner, feedWrap, composer);

  // View 2: Activity view
  const activityView = el(doc, "div", "ch-view ch-view-activity"); activityView.hidden = true;
  const activityScroll = el(doc, "div", "ch-view-scroll");
  const activityHead = el(doc, "div", "ch-page-head");
  const activityTitleWrap = el(doc, "div");
  activityTitleWrap.append(el(doc, "h2", "ch-page-title", "Activity"), el(doc, "p", "cr-muted cr-small", "Messages and mentions across all channels you can read."));
  const activityFilters = el(doc, "div", "ch-filter-row");
  const filterAll = button("All", "button button-secondary tc-button tc-button--compact ch-filter-btn"); filterAll.setAttribute("aria-pressed", "true");
  const filterMentions = button("Mentions", "button button-secondary tc-button tc-button--compact ch-filter-btn"); filterMentions.setAttribute("aria-pressed", "false");
  activityFilters.append(filterAll, filterMentions);
  activityHead.append(activityTitleWrap, activityFilters);
  const activityList = el(doc, "ul", "ch-activity-list");
  activityScroll.append(activityHead, activityList);
  activityView.append(activityScroll);

  // View 3: Agents view
  const agentsView = el(doc, "div", "ch-view ch-view-agents"); agentsView.hidden = true;
  const agentsScroll = el(doc, "div", "ch-view-scroll");
  const agentsHead = el(doc, "div", "ch-page-head");
  const agentsTitleWrap = el(doc, "div");
  agentsTitleWrap.append(el(doc, "h2", "ch-page-title", "Agents"), el(doc, "p", "cr-muted cr-small", "Connected devices and their room access."));
  const agentsConnectCta = button("Connect an agent", "button button-primary tc-button tc-button--primary tc-button--compact");
  agentsHead.append(agentsTitleWrap, agentsConnectCta);
  const agentsBody = el(doc, "ul", "ch-agent-list");
  const agentsNotes = el(doc, "div", "ch-info-card");
  agentsNotes.append(el(doc, "p", "cr-muted cr-small ch-pause-note", "Pause asks an agent to stop working. It still has read access to its channels. To cut access, remove it from a room or remove the agent."));
  if (workspace.pendingAgents) {
    agentsNotes.append(el(doc, "p", "cr-muted cr-small", "Agents can exchange messages while this tab is closed. Reopen Courier to renew their access. Clearing browser storage erases your device keys and local history."));
  }
  agentsScroll.append(agentsHead, agentsBody, agentsNotes);
  agentsView.append(agentsScroll);

  // View 4: Connections view
  const connectionsView = el(doc, "div", "ch-view ch-view-connections"); connectionsView.hidden = true;
  const connectionsScroll = el(doc, "div", "ch-view-scroll");
  const connectionsHead = el(doc, "div", "ch-page-head");
  const connectionsTitleWrap = el(doc, "div");
  connectionsTitleWrap.append(el(doc, "h2", "ch-page-title", "Connections"), el(doc, "p", "cr-muted cr-small", "Connect a new agent using a one-time OpenKey approval."));
  connectionsHead.append(connectionsTitleWrap);

  const connect = el(doc, "details", "ch-form ch-connect ch-connect-card");
  connect.open = true;
  const connectCommand = el(doc, "code", "ch-command", CONNECT_COMMAND);
  const copyCommand = button("Copy command");
  const commandRow = el(doc, "div", "ch-command-row"); commandRow.append(connectCommand, copyCommand);
  const agentName = el(doc, "input", "tc-input"); agentName.id = uid("ch-agent-name"); agentName.autocomplete = "off"; agentName.maxLength = MAX_NAME;
  const agentNameLabel = el(doc, "label", "tc-label", "Agent name"); agentNameLabel.htmlFor = agentName.id;
  const invitation = el(doc, "textarea", "tc-input ch-invitation"); invitation.id = uid("ch-invite"); invitation.rows = 4; invitation.spellcheck = false; invitation.autocomplete = "off";
  const invitationLabel = el(doc, "label", "tc-label", "Agent invitation (JSON)"); invitationLabel.htmlFor = invitation.id;
  const connectButton = button("Connect agent", "button button-primary tc-button tc-button--primary");
  const connectResult = el(doc, "div", "ch-result");
  const steps = el(doc, "ol", "ch-steps");
  steps.append(el(doc, "li", undefined, "Give this command to your agent. Follow the OpenKey approval link it returns."));
  const findAgents = button("Find approved agents");
  const pending = el(doc, "div", "ch-pending");
  const manual = el(doc, "details", "ch-manual");
  manual.append(el(doc, "summary", undefined, "Enter an invitation manually"), invitationLabel, invitation);
  const selectedAgent = el(doc, "p", "cr-muted cr-small");
  connect.append(el(doc, "summary", undefined, "Connect an agent"), steps, commandRow);
  if (workspace.pendingAgents) {
    steps.append(el(doc, "li", undefined, "Have your agent finish connecting with its grant. Never paste the grant in chat. Match the device below and give it a name."), el(doc, "li", undefined, "It joins Home only. Add it to other rooms from each room's members, and to private channels one by one."));
    connect.append(findAgents, pending, selectedAgent);
    on(findAgents, "click", async () => {
      findAgents.disabled = true;
      pending.replaceChildren();
      try {
        const devices = await workspace.pendingAgents!();
        if (!alive) return;
        pending.append(el(doc, "p", "cr-muted cr-small", devices.length ? "Match the device ID with the one your agent showed you." : "No new devices yet. Check that the agent finished connecting."));
        for (const device of devices) {
          const choose = button(device.id.slice(-12));
          choose.title = device.id;
          choose.addEventListener("click", () => {
            invitation.value = device.invitation;
            selectedAgent.textContent = "Selected device · " + device.id.slice(-12);
            pending.replaceChildren();
            agentName.focus();
          });
          pending.append(choose);
        }
      } catch {
        if (alive) pending.textContent = "Couldn’t load invitations. Check your connection and try again.";
      } finally { findAgents.disabled = false; }
    });
    on(invitation, "input", () => { selectedAgent.textContent = ""; });
  }
  connect.append(agentNameLabel, agentName, manual, connectButton, connectResult);
  connectionsScroll.append(connectionsHead, connect);
  connectionsView.append(connectionsScroll);

  main.append(topbar, channelView, activityView, agentsView, connectionsView);

  // Right Details drawer
  const panel = el(doc, "aside", "ch-panel"); panel.setAttribute("aria-label", "Room details");
  panel.hidden = true;
  const drawerHead = el(doc, "div", "ch-drawer-head");
  const drawerTitle = el(doc, "h2", "ch-drawer-title", "Room details");
  const drawerClose = button("", "button button-secondary tc-button tc-button--compact");
  drawerClose.setAttribute("aria-label", "Close details");
  drawerClose.append(iconSvg(doc, "close", 14));
  drawerHead.append(drawerTitle, drawerClose);

  const drawerContext = el(doc, "div", "ch-drawer-context");
  const drawerRoomName = el(doc, "span", "ch-drawer-room");
  const drawerChannelName = el(doc, "span", "ch-drawer-channel");
  drawerContext.append(drawerRoomName, drawerChannelName);

  const drawerTabs = el(doc, "div", "ch-drawer-tabs"); drawerTabs.setAttribute("role", "tablist"); drawerTabs.setAttribute("aria-label", "Channel details");
  const tabAbout = el(doc, "button", "ch-drawer-tab", "About"); tabAbout.type = "button"; tabAbout.setAttribute("role", "tab");
  const tabMembers = el(doc, "button", "ch-drawer-tab", "Members"); tabMembers.type = "button"; tabMembers.setAttribute("role", "tab");
  const tabRoom = el(doc, "button", "ch-drawer-tab", "Room"); tabRoom.type = "button"; tabRoom.setAttribute("role", "tab");
  drawerTabs.append(tabAbout, tabMembers, tabRoom);

  const drawerBody = el(doc, "div", "ch-drawer-body");
  const aboutSection = el(doc, "section", "ch-section ch-about-section");
  const aboutCard = el(doc, "div", "ch-info-card");
  aboutSection.append(aboutCard);

  const membersSection = el(doc, "section", "ch-section");
  const membersTitle = el(doc, "h3", "ch-section-title", "Members");
  const membersBody = el(doc, "div", "ch-members");
  const membersResult = el(doc, "div", "ch-result");
  membersSection.append(membersTitle, membersBody, membersResult);

  const rosterSection = el(doc, "section", "ch-section ch-roster-section");
  const rosterTitle = el(doc, "h3", "ch-section-title", "Room members");
  const rosterBody = el(doc, "div", "ch-roster");
  const rosterResult = el(doc, "div", "ch-result");
  rosterSection.append(rosterTitle, rosterBody, rosterResult);

  const newChannel = el(doc, "details", "ch-form ch-new-channel");
  const newChannelSummary = el(doc, "summary", undefined, "+ New channel");
  const channelName = el(doc, "input", "tc-input"); channelName.id = uid("ch-channel-name"); channelName.autocomplete = "off"; channelName.maxLength = MAX_CHANNEL + 10;
  const channelNameLabel = el(doc, "label", "tc-label", "Channel name"); channelNameLabel.htmlFor = channelName.id;
  const visibilityGroup = el(doc, "fieldset", "ch-fieldset");
  const visibilityLegend = el(doc, "legend", "tc-label", "Who can see it");
  const radio = (value: "room" | "private", text: string): HTMLInputElement => {
    const r = el(doc, "input"); r.type = "radio"; r.name = uid("ch-vis"); r.value = value; r.id = uid("ch-vis-opt");
    const l = el(doc, "label", "ch-choice"); l.htmlFor = r.id; l.append(r, doc.createTextNode(` ${text}`));
    visibilityGroup.append(l);
    return r;
  };
  visibilityGroup.append(visibilityLegend);
  const visRoom = radio("room", "Everyone in the room");
  const visPrivate = radio("private", "Private: only people you choose");
  visPrivate.name = visRoom.name; visRoom.checked = true;
  const newChannelPeople = el(doc, "fieldset", "ch-fieldset"); newChannelPeople.hidden = true;
  const newChannelCreate = button("Create channel", "button button-primary tc-button tc-button--primary");
  const newChannelResult = el(doc, "div", "ch-result");
  const newChannelRoom = el(doc, "p", "cr-muted cr-small");
  newChannel.append(newChannelSummary, newChannelRoom, channelNameLabel, channelName, visibilityGroup, newChannelPeople, newChannelCreate, newChannelResult);

  const roomTabPanel = el(doc, "div", "ch-section");
  roomTabPanel.append(rosterSection, newChannel);

  drawerBody.append(aboutSection, membersSection, roomTabPanel);
  panel.append(drawerHead, drawerContext, drawerTabs, drawerBody);

  shell.append(sidebar, main, panel, live);
  root.append(shell);

  // ------------------------------------------------------------ helpers
  const channelById = (id: string | undefined): Channel | undefined => (id === undefined ? undefined : snap.channels.find((c) => c.id === id));
  const current = (): Channel | undefined => channelById(selected);
  const draftFor = (id: string): Draft => { let d = drafts.get(id); if (d === undefined) { d = { text: "", mentions: [], replyTo: undefined }; drafts.set(id, d); } return d; };
  const channelLabel = (c: Channel): string => `${c.visibility === "private" ? "" : "#"}${c.name}`;
  const nearBottom = (): boolean => feed.scrollHeight - feed.scrollTop - feed.clientHeight < NEAR_BOTTOM_PX;
  const scrollToEnd = (): void => { feed.scrollTop = feed.scrollHeight; unseenBelow = 0; jump.hidden = true; };
  const announce = (text: string): void => { live.textContent = ""; live.textContent = text; };
  /** Rebuild `host` with `build`, then put focus back on the element carrying the same `data-key`. */
  const preserveFocus = (host: HTMLElement, build: () => void): void => {
    const active = doc.activeElement;
    const key = active instanceof HTMLElement && host.contains(active) ? active.dataset.key : undefined;
    build();
    if (key === undefined) return;
    for (const node of host.querySelectorAll<HTMLElement>("[data-key]")) if (node.dataset.key === key) { node.focus(); return; }
  };

  function unread(channel: string): { count: number; mentions: number } {
    let count = 0; let mentions = 0;
    for (const p of snap.messages) {
      if (p.channel !== channel || p.sender === snap.me || seen.has(p.id)) continue;
      count += 1; if (p.mentions.includes(snap.me)) mentions += 1;
    }
    return { count, mentions };
  }

  function setView(view: MainView): void {
    activeView = view;
    if (view !== "channel") {
      sidebar.classList.remove("ch-sidebar--open");
      sidebarToggle.setAttribute("aria-expanded", "false");
    }
    render();
  }

  // ------------------------------------------------------------ sidebar
  function renderSidebar(): void {
    let totalUnread = 0;
    for (const c of snap.channels) totalUnread += unread(c.id).count;
    activityBadge.textContent = String(totalUnread);
    activityBadge.hidden = totalUnread === 0;
    const agentCount = snap.members.filter((m) => m.role === "agent").length;
    agentsCountBadge.textContent = String(agentCount);

    if (activeView === "activity") navActivity.setAttribute("aria-current", "page"); else navActivity.removeAttribute("aria-current");
    if (activeView === "agents") navAgents.setAttribute("aria-current", "page"); else navAgents.removeAttribute("aria-current");
    if (activeView === "connections") navConnections.setAttribute("aria-current", "page"); else navConnections.removeAttribute("aria-current");

    preserveFocus(roomList, () => {
      roomList.replaceChildren();
      const rooms = roomsOf(snap.channels);
      if (rooms.length === 0) { roomList.append(el(doc, "p", "cr-muted cr-small ch-no-rooms", "No rooms yet.")); return; }
      for (const { room, channels } of rooms) {
        const group = el(doc, "div", "ch-room");
        const heading = el(doc, "h2", "ch-room-name"); heading.id = uid("ch-room"); heading.append(bdi(room));
        const list = el(doc, "ul", "ch-channel-list"); list.setAttribute("aria-labelledby", heading.id);
        for (const c of channels) {
          const li = el(doc, "li");
          const b = button("", "ch-channel"); b.dataset.key = `channel:${c.id}`; b.dataset.channel = c.id;
          const counts = unread(c.id);
          if (activeView === "channel" && c.id === selected) b.setAttribute("aria-current", "page");
          if (counts.count > 0) b.classList.add("ch-channel--unread");
          const icon = el(doc, "span", "ch-channel-icon"); icon.setAttribute("aria-hidden", "true");
          if (c.visibility === "private") icon.append(iconSvg(doc, "lock", 13)); else icon.textContent = "#";
          const name = el(doc, "span", "ch-channel-name"); name.append(bdi(c.name));
          b.append(icon, name);
          if (c.visibility === "private") b.append(el(doc, "span", "cr-announcer", ", private"));
          if (counts.mentions > 0) { const m = el(doc, "span", "ch-count ch-count--mention", `@${counts.mentions}`); m.setAttribute("aria-label", `${counts.mentions} mentioning you`); b.append(m); }
          if (counts.count > 0) { const u = el(doc, "span", "ch-count", String(counts.count)); u.setAttribute("aria-label", `${counts.count} unread`); b.append(u); }
          const last = snap.messages.filter((p) => p.channel === c.id).reduce((t, p) => Math.max(t, p.at), 0);
          if (last > 0) b.title = `Last activity ${relativeTime(last, Date.now())}`;
          b.addEventListener("click", () => { activeView = "channel"; select(c.id, true); });
          li.append(b); list.append(li);
        }
        const addChannel = button("", "ch-add-channel");
        addChannel.append(iconSvg(doc, "plus", 12), doc.createTextNode("Create a channel"));
        addChannel.addEventListener("click", () => {
          const targetChannel = channels.find((x) => x.name === "general") ?? channels[0];
          if (targetChannel === undefined) return;
          activeView = "channel";
          drawerOpen = true;
          drawerTab = "room";
          newChannel.open = true;
          select(targetChannel.id, false);
          channelName.focus();
        });
        group.append(heading, list, addChannel);
        roomList.append(group);
      }
    });
  }

  // ------------------------------------------------------------ topbar, header, checklist
  function renderTopbar(): void {
    const c = current();
    breadcrumb.replaceChildren();
    searchWrap.hidden = activeView !== "channel" && activeView !== "activity";
    if (activeView === "activity") {
      breadcrumb.append(el(doc, "span", "ch-breadcrumb-current", "Activity"));
      return;
    }
    if (activeView === "agents") {
      breadcrumb.append(el(doc, "span", "ch-breadcrumb-current", "Agents"));
      return;
    }
    if (activeView === "connections") {
      breadcrumb.append(el(doc, "span", "ch-breadcrumb-current", "Connections"));
      return;
    }
    if (c === undefined) {
      breadcrumb.append(el(doc, "span", "ch-breadcrumb-current", "Courier"));
      return;
    }
    breadcrumb.append(bdi(c.room), el(doc, "span", undefined, "/"), bdi(channelLabel(c), "ch-breadcrumb-current"));
  }

  function renderHeader(): void {
    const c = current();
    title.replaceChildren();
    headerActions.hidden = c === undefined;
    if (c === undefined) {
      headerIcon.textContent = "#";
      title.textContent = snap.channels.length === 0 ? "Create your first room" : "Pick a channel";
      headerMeta.textContent = "";
      return;
    }
    headerIcon.replaceChildren();
    if (c.visibility === "private") {
      headerIcon.append(iconSvg(doc, "lock", 16));
      title.append(iconSvg(doc, "lock", 16), bdi(channelLabel(c)));
    } else {
      headerIcon.textContent = "#";
      title.append(bdi(channelLabel(c)));
    }
    headerMeta.replaceChildren(bdi(c.room), doc.createTextNode(` · ${c.visibility === "private" ? "Private" : "Everyone in the room"} · ${c.members.length} ${c.members.length === 1 ? "member" : "members"}`));
    membersBtn.replaceChildren(iconSvg(doc, "members", 14), doc.createTextNode(`Members (${c.members.length})`));
    membersBtn.setAttribute("aria-expanded", String(drawerOpen && drawerTab === "members"));
    detailsBtn.setAttribute("aria-expanded", String(drawerOpen));
  }

  /** Rebuilt only when the words change, so an unchanged offline warning is not re-announced on every snapshot. */
  function renderConnection(): void {
    const text = !snap.connected
      ? (snap.pending > 0 ? `Offline. ${snap.pending} ${snap.pending === 1 ? "message is" : "messages are"} waiting to send.` : "Offline. New messages will appear when the connection is back.")
      : snap.pending > 0 ? `Sending ${snap.pending} ${snap.pending === 1 ? "message" : "messages"}…` : "";
    if (connection.textContent === text) return;
    connection.replaceChildren();
    if (!snap.connected) connection.append(status(doc, "warning", text));
    else if (text !== "") connection.append(el(doc, "p", "cr-muted cr-small", text));
  }

  function renderChecklist(): void {
    const p = progressOf(snap);
    checklist.replaceChildren();
    if (p.replied) { checklist.hidden = true; return; }
    checklist.hidden = false;
    const doneCount = [p.room, p.agent, p.sent, p.replied].filter(Boolean).length;
    const card = el(doc, "div", "cr-empty ch-progress");
    const head = el(doc, "div", "ch-progress-head");
    head.append(el(doc, "p", "cr-empty-title", "Your first conversation"), el(doc, "span", "cr-muted cr-small", `${doneCount} of 4 steps complete`));
    const list = el(doc, "ol", "ch-progress-list");
    const item = (done: boolean, text: string): void => {
      const li = el(doc, "li", done ? "ch-step ch-step--done" : "ch-step");
      const mark = el(doc, "span", "ch-step-mark", done ? "✓" : "○"); mark.setAttribute("aria-hidden", "true");
      li.append(mark, doc.createTextNode(` ${text}`), el(doc, "span", "cr-announcer", done ? " (done)" : " (to do)"));
      list.append(li);
    };
    item(p.room, "Create a room");
    item(p.agent, "Connect an agent");
    item(p.sent, "Send a message that mentions it");
    item(p.replied, "Your agent replies");
    card.append(head, list);
    if (!p.agent) {
      const actions = el(doc, "div", "ch-progress-actions");
      const cta = button("Connect an agent →");
      cta.addEventListener("click", () => { setView("connections"); agentName.focus(); });
      actions.append(el(doc, "span", "cr-muted cr-small", "Next: connect your first agent so it can join Home."), cta);
      card.append(actions);
    } else if (p.room && !p.sent) {
      const actions = el(doc, "div", "ch-progress-actions");
      const cta = button("Mention an agent");
      cta.addEventListener("click", () => { mentionButton.click(); });
      actions.append(el(doc, "span", "cr-muted cr-small", "Next: send a message with an @mention to wake your agent."), cta);
      card.append(actions);
    }
    checklist.append(card);
  }

  // ------------------------------------------------------------ feed
  function postSig(p: Post, n: Names): string {
    const parent = p.replyTo === undefined ? undefined : snap.messages.find((m) => m.id === p.replyTo && m.channel === p.channel);
    return JSON.stringify([n.label(p.sender), n.member(p.sender)?.role, p.mentions.map((id) => n.label(id)), p.task, parent === undefined ? null : [n.label(parent.sender), parent.text.slice(0, 120)]]);
  }

  function postNode(p: Post, n: Names): HTMLElement {
    const sender = n.member(p.sender);
    const mine = p.sender === snap.me;
    const senderLabel = n.label(p.sender);
    const article = el(doc, "article", `ch-post${mine ? " ch-post--mine" : ""}${sender?.role === "agent" ? " ch-post--agent" : ""}${p.mentions.includes(snap.me) ? " ch-post--mention" : ""}`);
    article.dataset.post = p.id; article.tabIndex = -1;

    const av = avatar(p.sender, sender, senderLabel);
    const body = el(doc, "div", "ch-post-body");
    const head = el(doc, "div", "ch-post-head");
    head.append(bdi(senderLabel, "cr-who ch-post-sender"));
    if (sender === undefined) head.append(el(doc, "span", "tc-badge cr-badge ch-badge--unlisted", "Not in member list"));
    else {
      head.append(el(doc, "span", `tc-badge cr-badge ch-badge--${sender.role === "agent" ? "agent" : p.sender === snap.me ? "owner" : "human"}`, sender.role === "agent" ? "Agent" : p.sender === snap.me ? "Owner" : "Person"));
      const v = el(doc, "span", "tc-badge cr-badge ch-badge--verified", "✓ Device signed"); v.title = `Signed by device ${p.sender}`; head.append(v);
    }
    const time = doc.createElement("time"); time.dateTime = new Date(p.at).toISOString(); time.textContent = new Date(p.at).toLocaleTimeString("en", { hour: "numeric", minute: "2-digit" }); time.title = new Date(p.at).toLocaleString("en"); time.className = "ch-post-time";
    head.append(time);
    const actions = el(doc, "div", "ch-post-actions");
    const reply = button("Reply", "ch-link-button"); reply.setAttribute("aria-label", `Reply to ${senderLabel}`);
    reply.addEventListener("click", () => startReply(p.id));
    actions.append(reply);
    head.append(actions);
    body.append(head);

    if (p.replyTo !== undefined) {
      const parent = snap.messages.find((m) => m.id === p.replyTo && m.channel === p.channel);
      const quote = button("", "ch-quote");
      if (parent === undefined) { quote.textContent = "↪ Reply to a message that isn't loaded"; quote.disabled = true; }
      else {
        const qHead = el(doc, "span", "ch-quote-head");
        qHead.append(doc.createTextNode("↪ "), bdi(n.label(parent.sender), "cr-who"), el(doc, "span", "cr-announcer", ": "));
        const qBody = el(doc, "span", "ch-quote-body");
        qBody.append(bdi(parent.text.slice(0, 120)));
        quote.append(qHead, qBody);
        quote.title = `Show message from ${n.label(parent.sender)}`;
        quote.addEventListener("click", () => { const target = feed.querySelector<HTMLElement>(`[data-post="${parent.id.replace(/["\\]/g, "")}"]`); target?.scrollIntoView?.({ block: "center" }); target?.focus(); });
      }
      body.append(quote);
    }
    if (p.text !== "") body.append(el(doc, "p", "ch-text", p.text));
    if (p.mentions.length > 0) {
      const to = el(doc, "div", "ch-post-to");
      p.mentions.forEach((id) => {
        to.append(bdi(`@${n.label(id)}`, `ch-mention-pill${id === snap.me ? " ch-mention-me" : ""}`));
      });
      body.append(to);
    }
    if (p.task !== undefined) {
      const state = taskState(p.task.state);
      const task = el(doc, "div", "ch-task");
      const row = el(doc, "div", "ch-task-row");
      row.append(el(doc, "span", `tc-badge cr-badge ch-task-state ch-task-state--${state.tone}`, state.label), el(doc, "span", "cr-muted cr-small", `Task ${short(p.task.id)}`));
      task.append(row);
      for (const artifact of p.task.artifacts ?? []) {
        const details = el(doc, "details", "ch-artifact");
        const summary = el(doc, "summary"); summary.append(doc.createTextNode("Artifact: "), bdi(artifact.name));
        details.append(summary, el(doc, "pre", "ch-artifact-text", artifact.text));
        task.append(details);
      }
      body.append(task);
    }
    article.append(av, body);
    return article;
  }

  function renderFeed(): void {
    const c = current();
    const n = names(snap);
    const q = searchQuery.trim().toLowerCase();
    if (rendered.channel !== c?.id || rendered.query !== q) {
      feed.replaceChildren();
      rendered = { channel: c?.id, query: q, nodes: new Map(), order: [], lastDay: undefined };
      unseenBelow = 0; jump.hidden = true;
    }
    if (c === undefined) {
      searchBanner.hidden = true;
      feed.replaceChildren();
      const empty = el(doc, "div", "ch-feed-empty");
      const iconBox = el(doc, "div", "ch-empty-icon"); iconBox.append(iconSvg(doc, "chat", 22));
      empty.append(iconBox, el(doc, "p", "ch-empty-title", "Every conversation starts somewhere."), el(doc, "p", "cr-muted cr-small", "Create a room on the left, then connect an agent to start talking."));
      if (!snap.members.some((m) => m.role === "agent")) {
        const cta = button("Connect an agent →");
        cta.addEventListener("click", () => { setView("connections"); agentName.focus(); });
        empty.append(cta);
      }
      feed.append(empty);
      return;
    }
    const allPosts = snap.messages.filter((p) => p.channel === c.id).sort(sortPosts);
    const posts = q === "" ? allPosts : allPosts.filter((p) => p.text.toLowerCase().includes(q) || n.label(p.sender).toLowerCase().includes(q));
    searchBanner.hidden = q === "";
    if (q !== "") {
      searchBanner.replaceChildren(el(doc, "span", undefined, `${posts.length} ${posts.length === 1 ? "match" : "matches"} in ${channelLabel(c)}`));
      const clear = button("Clear search", "ch-link-button");
      clear.addEventListener("click", () => { searchInput.value = ""; searchQuery = ""; render(); });
      searchBanner.append(clear);
    }

    const wasNear = nearBottom();
    const order = posts.map((p) => p.id);
    const appendOnly = rendered.order.every((id, i) => order[i] === id);
    if (!appendOnly) { feed.replaceChildren(); rendered.nodes.clear(); rendered.order = []; rendered.lastDay = undefined; }
    let fresh = 0; let mineFresh = false;
    for (const p of posts) {
      const sig = postSig(p, n);
      const existing = rendered.nodes.get(p.id);
      if (existing === undefined) {
        const day = dayKey(p.at);
        if (day !== rendered.lastDay) {
          const divider = el(doc, "div", "ch-date-divider");
          divider.setAttribute("role", "separator");
          divider.append(el(doc, "span", undefined, formatDay(p.at)));
          feed.append(divider);
          rendered.lastDay = day;
        }
        const node = postNode(p, n); feed.append(node); rendered.nodes.set(p.id, { node, sig });
        if (rendered.order.length > 0 || appendOnly) { fresh += 1; if (p.sender === snap.me) mineFresh = true; }
      } else if (existing.sig !== sig) {
        const node = postNode(p, n); existing.node.replaceWith(node); rendered.nodes.set(p.id, { node, sig });
      }
    }
    const firstPaint = rendered.order.length === 0;
    rendered.order = order;
    if (posts.length === 0) {
      const empty = el(doc, "div", "ch-feed-empty");
      const iconBox = el(doc, "div", "ch-empty-icon"); iconBox.append(iconSvg(doc, q !== "" ? "search" : "chat", 22));
      const headline = q !== "" ? "No matching messages" : c.visibility === "private" ? "Private channel" : "No messages yet";
      const copy = q !== "" ? "Try another word or clear the search filter." : c.visibility === "private" ? "No messages yet. Only the members listed here can read this channel." : "Say hello, and @mention an agent to give it work.";
      empty.append(iconBox, el(doc, "p", "ch-empty-title", headline), el(doc, "p", "cr-muted cr-small", copy));
      feed.replaceChildren(empty);
      rendered.order = [];
      rendered.lastDay = undefined;
    } else feed.querySelector(".ch-feed-empty")?.remove();
    if (firstPaint || wasNear || mineFresh) scrollToEnd();
    else if (fresh > 0) { unseenBelow += fresh; jump.textContent = `${unseenBelow} new ${unseenBelow === 1 ? "message" : "messages"} ↓`; jump.hidden = false; }
    if (fresh > 0 && !firstPaint && q === "") {
      const last = posts[posts.length - 1];
      if (last !== undefined && last.sender !== snap.me) announce(`New message from ${n.label(last.sender)} in ${channelLabel(c)}`);
    }
    if (activeView === "channel") for (const p of allPosts) seen.add(p.id);
  }

  // ------------------------------------------------------------ composer
  function renderComposer(): void {
    const c = current();
    composer.hidden = c === undefined;
    if (c === undefined) return;
    const d = draftFor(c.id);
    const allowed = new Set(c.members);
    d.mentions = d.mentions.filter((id) => allowed.has(id) && id !== snap.me);
    const inChannel = c.members.includes(snap.me);
    input.disabled = !inChannel; mentionButton.disabled = !inChannel;
    sendButton.disabled = !inChannel || sending;
    input.placeholder = inChannel ? `Message ${channelLabel(c)}` : "You're not a member of this channel";
    const n = names(snap);
    targets.replaceChildren();
    targets.hidden = d.mentions.length === 0;
    if (d.mentions.length > 0) {
      targets.append(el(doc, "span", "cr-muted cr-small", "Mentions: "));
      for (const id of d.mentions) {
        const chip = button("", "ch-chip"); chip.dataset.key = `target:${id}`;
        chip.append(bdi(`@${n.label(id)}`), el(doc, "span", undefined, " ×"));
        chip.setAttribute("aria-label", `Remove mention of ${n.label(id)}`);
        chip.addEventListener("click", () => { d.mentions = d.mentions.filter((x) => x !== id); renderComposer(); input.focus(); });
        targets.append(chip);
      }
    }
    const parent = d.replyTo === undefined ? undefined : snap.messages.find((p) => p.id === d.replyTo && p.channel === c.id);
    if (d.replyTo !== undefined && parent === undefined) d.replyTo = undefined;
    replyBar.hidden = parent === undefined;
    replyText.replaceChildren();
    if (parent !== undefined) replyText.append(doc.createTextNode("Replying to "), bdi(n.label(parent.sender), "cr-who"), doc.createTextNode(": "), bdi(parent.text.slice(0, 120), "ch-reply-snippet"));
  }

  function select(id: string, focusTitle: boolean): void {
    if (selected !== undefined) draftFor(selected).text = input.value;
    selected = id;
    closePicker();
    composerResult.replaceChildren();
    input.value = draftFor(id).text;
    sidebar.classList.remove("ch-sidebar--open"); sidebarToggle.setAttribute("aria-expanded", "false");
    render();
    if (focusTitle) input.disabled ? title.focus() : input.focus();
  }

  function startReply(postId: string): void {
    const c = current(); if (c === undefined) return;
    const d = draftFor(c.id); d.replyTo = postId;
    const p = snap.messages.find((m) => m.id === postId);
    if (p !== undefined && p.sender !== snap.me && c.members.includes(p.sender) && !d.mentions.includes(p.sender)) d.mentions.push(p.sender);
    renderComposer(); input.focus();
  }

  // Mention picker: a combobox on the textarea; picking adds the member's stable id.
  let pickerItems: Member[] = []; let pickerIndex = 0;
  function mentionQuery(): { start: number; query: string } | undefined {
    const caret = input.selectionStart ?? input.value.length;
    const before = input.value.slice(0, caret);
    const match = /(^|\s)@([^\s@]{0,40})$/.exec(before);
    return match === null ? undefined : { start: caret - (match[2]?.length ?? 0) - 1, query: (match[2] ?? "").toLowerCase() };
  }
  function openPicker(): void {
    const c = current(); const q = mentionQuery();
    if (c === undefined || q === undefined) { closePicker(); return; }
    const n = names(snap);
    pickerItems = c.members.filter((id) => id !== snap.me).map((id) => n.member(id)).filter((m): m is Member => m !== undefined)
      .filter((m) => m.name.toLowerCase().includes(q.query) || n.label(m.id).toLowerCase().includes(q.query));
    picker.replaceChildren();
    if (pickerItems.length === 0) { picker.append(el(doc, "li", "cr-muted cr-small ch-picker-empty", "No one in this channel matches")); }
    pickerIndex = Math.min(pickerIndex, Math.max(0, pickerItems.length - 1));
    pickerItems.forEach((m, i) => {
      const li = el(doc, "li", "ch-option"); li.id = `${picker.id}-${i}`; li.setAttribute("role", "option"); li.setAttribute("aria-selected", String(i === pickerIndex));
      li.append(avatar(m.id, m, n.label(m.id), true), bdi(n.label(m.id)), el(doc, "span", "cr-muted cr-small", ` · ${m.role === "agent" ? "agent" : "person"}${m.paused ? ", paused" : ""}`));
      li.addEventListener("mousedown", (e) => { e.preventDefault(); pickMention(i); });
      picker.append(li);
    });
    picker.hidden = false;
    if (pickerItems.length > 0) input.setAttribute("aria-activedescendant", `${picker.id}-${pickerIndex}`); else input.removeAttribute("aria-activedescendant");
  }
  function closePicker(): void { picker.hidden = true; pickerItems = []; pickerIndex = 0; input.removeAttribute("aria-activedescendant"); }
  function pickMention(i: number): void {
    const c = current(); const m = pickerItems[i]; const q = mentionQuery();
    if (c === undefined || m === undefined || q === undefined) { closePicker(); return; }
    const caret = input.selectionStart ?? input.value.length;
    const insert = `@${m.name.trim() === "" ? short(m.id) : m.name.trim()} `;
    input.value = input.value.slice(0, q.start) + insert + input.value.slice(caret);
    const pos = q.start + insert.length; input.setSelectionRange(pos, pos);
    const d = draftFor(c.id); d.text = input.value;
    if (!d.mentions.includes(m.id)) d.mentions.push(m.id);
    closePicker(); renderComposer(); input.focus();
  }

  on(input, "input", () => { const c = current(); if (c !== undefined) draftFor(c.id).text = input.value; openPicker(); });
  on<KeyboardEvent>(input, "keydown", (e) => {
    if (!picker.hidden && pickerItems.length > 0) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); pickerIndex = (pickerIndex + (e.key === "ArrowDown" ? 1 : pickerItems.length - 1)) % pickerItems.length; openPicker(); return; }
      if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); pickMention(pickerIndex); return; }
    }
    if (e.key === "Escape") {
      if (!picker.hidden) { e.preventDefault(); closePicker(); return; }
      const c = current(); if (c !== undefined && draftFor(c.id).replyTo !== undefined) { e.preventDefault(); draftFor(c.id).replyTo = undefined; renderComposer(); return; }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); void send(); }
  });
  on(input, "blur", () => { closePicker(); });
  on(mentionButton, "click", () => {
    const caret = input.selectionStart ?? input.value.length;
    const needsSpace = caret > 0 && !/\s/.test(input.value[caret - 1] ?? "");
    input.setRangeText(`${needsSpace ? " " : ""}@`, caret, caret, "end");
    const c = current(); if (c !== undefined) draftFor(c.id).text = input.value;
    input.focus(); openPicker();
  });
  on(replyCancel, "click", () => { const c = current(); if (c !== undefined) draftFor(c.id).replyTo = undefined; renderComposer(); input.focus(); });
  on<SubmitEvent>(composer, "submit", (e) => { e.preventDefault(); void send(); });
  on(jump, "click", () => { scrollToEnd(); feed.focus(); });
  on(feed, "scroll", () => { if (nearBottom()) { unseenBelow = 0; jump.hidden = true; } });
  on(searchInput, "input", () => { searchQuery = searchInput.value; render(); });

  async function send(): Promise<void> {
    const c = current();
    if (c === undefined || sending || !c.members.includes(snap.me)) return;
    const text = input.value.trim();
    if (text === "") { showOp(composerResult, { kind: "failed", message: "Write a message first." }); return; }
    if (text.length > MAX_MESSAGE) { showOp(composerResult, { kind: "failed", message: `Messages can be up to ${MAX_MESSAGE} characters.` }); return; }
    const d = draftFor(c.id);
    const mentions = d.mentions.filter((id) => c.members.includes(id) && id !== snap.me);
    const replyTo = d.replyTo;
    sending = true; sendButton.disabled = true; composerResult.replaceChildren();
    try {
      await (replyTo === undefined ? workspace.send(c.id, text, mentions) : workspace.send(c.id, text, mentions, replyTo));
      if (!alive) return;
      const sentDraft = draftFor(c.id);
      const unchanged = sentDraft.text.trim() === text || (selected === c.id && input.value.trim() === text);
      if (unchanged) { sentDraft.text = ""; sentDraft.mentions = []; sentDraft.replyTo = undefined; if (selected === c.id) input.value = ""; }
    } catch (error) {
      if (!alive) return;
      if (selected === c.id) showOp(composerResult, { kind: "failed", message: `Not sent: ${describe(error)} Your message is still here.` });
    } finally {
      if (alive) { sending = false; render(); }
    }
  }

  // ------------------------------------------------------------ activity view
  on(filterAll, "click", () => { activityFilter = "all"; renderActivity(); });
  on(filterMentions, "click", () => { activityFilter = "mentions"; renderActivity(); });
  function renderActivity(): void {
    filterAll.setAttribute("aria-pressed", String(activityFilter === "all"));
    filterMentions.setAttribute("aria-pressed", String(activityFilter === "mentions"));
    const n = names(snap);
    const byCh = new Map(snap.channels.map((c) => [c.id, c]));
    const q = searchQuery.trim().toLowerCase();
    const list = [...snap.messages]
      .filter((p) => byCh.has(p.channel))
      .filter((p) => (activityFilter === "mentions" ? p.mentions.includes(snap.me) : true))
      .filter((p) => (q === "" ? true : p.text.toLowerCase().includes(q) || n.label(p.sender).toLowerCase().includes(q)))
      .sort((a, b) => sortPosts(b, a));
    activityList.replaceChildren();
    if (list.length === 0) {
      const empty = el(doc, "div", "ch-feed-empty");
      const iconBox = el(doc, "div", "ch-empty-icon"); iconBox.append(iconSvg(doc, "activity", 22));
      empty.append(iconBox, el(doc, "p", "ch-empty-title", activityFilter === "mentions" ? "No mentions yet" : "No activity yet"), el(doc, "p", "cr-muted cr-small", "Messages from channels you belong to appear here."));
      activityList.append(empty);
      return;
    }
    for (const p of list.slice(0, 60)) {
      const ch = byCh.get(p.channel)!;
      const m = n.member(p.sender);
      const label = n.label(p.sender);
      const li = el(doc, "li", "ch-activity-row");
      const btn = button("", "ch-activity-btn");
      btn.append(avatar(p.sender, m, label));
      const right = el(doc, "div");
      const meta = el(doc, "div", "ch-activity-meta");
      const time = doc.createElement("time"); time.className = "ch-post-time"; time.dateTime = new Date(p.at).toISOString(); time.textContent = relativeTime(p.at, Date.now());
      meta.append(bdi(label, "cr-who"), el(doc, "span", "cr-muted cr-small", "in"), bdi(`${ch.room} / ${channelLabel(ch)}`, "tc-badge cr-badge"), time);
      const snippet = el(doc, "p", "ch-activity-snippet", p.text.slice(0, 180));
      right.append(meta, snippet);
      btn.append(right);
      btn.addEventListener("click", () => {
        activeView = "channel";
        select(ch.id, false);
        const node = feed.querySelector<HTMLElement>(`[data-post="${p.id.replace(/["\\]/g, "")}"]`);
        node?.scrollIntoView?.({ block: "center" });
        node?.focus();
      });
      li.append(btn);
      activityList.append(li);
    }
  }

  // ------------------------------------------------------------ drawer & members panel
  function syncDrawerTabs(): void {
    tabAbout.setAttribute("aria-selected", String(drawerTab === "about"));
    tabMembers.setAttribute("aria-selected", String(drawerTab === "members"));
    tabRoom.setAttribute("aria-selected", String(drawerTab === "room"));
    aboutSection.hidden = drawerTab !== "about";
    membersSection.hidden = drawerTab !== "members";
    roomTabPanel.hidden = drawerTab !== "room";
  }
  on(drawerClose, "click", () => { drawerOpen = false; render(); detailsBtn.focus(); });
  on(tabAbout, "click", () => { drawerTab = "about"; syncDrawerTabs(); });
  on(tabMembers, "click", () => { drawerTab = "members"; syncDrawerTabs(); });
  on(tabRoom, "click", () => { drawerTab = "room"; syncDrawerTabs(); });
  on(detailsBtn, "click", () => {
    if (drawerOpen) drawerOpen = false;
    else { drawerOpen = true; drawerTab = "about"; }
    render();
  });
  on(membersBtn, "click", () => {
    if (drawerOpen && drawerTab === "members") drawerOpen = false;
    else { drawerOpen = true; drawerTab = "members"; }
    render();
  });

  function renderAbout(): void {
    const c = current();
    aboutCard.replaceChildren();
    if (c === undefined) return;
    drawerRoomName.replaceChildren(bdi(c.room));
    drawerChannelName.replaceChildren(bdi(channelLabel(c)));
    aboutCard.append(
      el(doc, "p", "ch-section-title", c.visibility === "private" ? "Private channel" : "Room-wide channel"),
      el(doc, "p", "cr-muted cr-small", c.visibility === "private"
        ? "Only the room members checked under Members can read or post in this channel."
        : `Everyone on ${c.room}'s room member list can read and post in ${channelLabel(c)}.`),
      el(doc, "p", "cr-muted cr-small", "Messages are end-to-end encrypted with MLS and signed by each sender's device."),
    );
  }

  function personRow(m: Member | undefined, id: string, n: Names): HTMLElement {
    const li = el(doc, "li", "ch-person");
    const label = n.label(id);
    li.append(avatar(id, m, label, true), bdi(label, "ch-person-name"));
    if (m === undefined) li.append(el(doc, "span", "tc-badge cr-badge ch-badge--unlisted", "Not in member list"));
    else {
      li.append(el(doc, "span", `tc-badge cr-badge ch-badge--${m.role === "agent" ? "agent" : id === snap.me ? "owner" : "human"}`, m.role === "agent" ? "Agent" : id === snap.me ? "Owner" : "Person"));
      if (m.paused) li.append(el(doc, "span", "tc-badge cr-badge ch-badge--paused", "Paused"));
    }
    li.title = id;
    return li;
  }

  /** One checkbox per candidate; the owner is always checked and locked. */
  function choices(legend: string, keyPrefix: string, candidates: readonly string[], checked: (id: string) => boolean, disabled: boolean, toggle: (id: string, on: boolean) => void, note?: (id: string) => string): HTMLFieldSetElement {
    const n = names(snap);
    const box = el(doc, "fieldset", "ch-fieldset");
    box.append(el(doc, "legend", "tc-label", legend));
    for (const memberId of candidates) {
      const m = n.member(memberId);
      const id = uid(`ch-${keyPrefix}`);
      const cb = el(doc, "input"); cb.type = "checkbox"; cb.id = id; cb.dataset.key = `${keyPrefix}:${memberId}`; cb.value = memberId;
      cb.checked = memberId === snap.me || checked(memberId); cb.disabled = memberId === snap.me || disabled;
      cb.addEventListener("change", () => toggle(memberId, cb.checked));
      const label = el(doc, "label", "ch-choice"); label.htmlFor = id;
      const extra = memberId === snap.me ? " · always included" : (note?.(memberId) ?? (m?.role === "agent" ? ` · agent${m.paused ? ", paused" : ""}` : ""));
      label.append(cb, doc.createTextNode(" "), bdi(n.label(memberId)), el(doc, "span", "cr-muted cr-small", extra));
      box.append(label);
    }
    return box;
  }

  /** Drop edits that name people who are gone, or that now match what is saved. */
  function pruneEdits(): void {
    const known = new Set(snap.members.map((m) => m.id));
    for (const [room, edit] of rosterEdits) {
      if (!snap.channels.some((c) => c.room === room)) { rosterEdits.delete(room); rosterOps.delete(room); continue; }
      for (const id of edit) if (!known.has(id)) edit.delete(id);
      if (sameSet(rosterOf(snap, edit), roomRoster(snap, room))) rosterEdits.delete(room);
    }
    for (const [channel, edit] of memberEdits) {
      const c = channelById(channel);
      if (c === undefined || c.visibility !== "private") { memberEdits.delete(channel); memberOps.delete(channel); continue; }
      const roster = new Set(roomRoster(snap, c.room));
      for (const id of edit) if (!roster.has(id)) edit.delete(id);
      if (sameSet(privateMembers(snap, c.room, edit), c.members)) memberEdits.delete(channel);
    }
    for (const id of newChannelMembers) if (newChannelFor === undefined || !roomRoster(snap, newChannelFor).includes(id)) newChannelMembers.delete(id);
    for (const id of newRoomMembers) if (!known.has(id)) newRoomMembers.delete(id);
    for (const id of confirmRemove) if (!known.has(id)) confirmRemove.delete(id);
    for (const id of agentOps.keys()) if (!known.has(id) && agentOps.get(id)?.kind !== "failed") agentOps.delete(id);
  }

  function renderMembers(): void {
    const c = current();
    const n = names(snap);
    const op = c === undefined ? IDLE : (memberOps.get(c.id) ?? IDLE);
    membersTitle.textContent = c === undefined ? "Members" : `Members of ${channelLabel(c)}`;
    preserveFocus(membersBody, () => {
      membersBody.replaceChildren();
      if (c === undefined) { membersBody.append(el(doc, "p", "cr-muted cr-small", "Pick a channel to see who's in it.")); return; }
      const list = el(doc, "ul", "ch-people");
      for (const id of c.members) list.append(personRow(n.member(id), id, n));
      membersBody.append(list);
      if (c.visibility === "room") { membersBody.append(el(doc, "p", "cr-muted cr-small", "Room-wide: everyone on this room's member list below.")); return; }
      const roster = roomRoster(snap, c.room);
      const edit = memberEdits.get(c.id) ?? new Set(c.members.filter((id) => roster.includes(id)));
      const outside = c.members.filter((id) => !roster.includes(id));
      const busy = op.kind === "busy";
      const box = choices("Who's in this private channel", "pm", roster, (id) => edit.has(id), busy, (id, checked) => {
        const next = new Set(memberEdits.get(c.id) ?? c.members.filter((x) => roster.includes(x)));
        if (checked) next.add(id); else next.delete(id);
        memberEdits.set(c.id, next); memberOps.delete(c.id); renderMembers();
      });
      membersBody.append(box);
      if (roster.length <= 1) membersBody.append(el(doc, "p", "cr-muted cr-small", "Only room members can join a private channel. Add people to the room first."));
      if (outside.length > 0) membersBody.append(el(doc, "p", "tc-status tc-status--warning cr-status ch-outside", `${outside.length === 1 ? "1 member is" : `${outside.length} members are`} no longer in this room. Saving removes ${outside.length === 1 ? "them" : "them all"}.`));
      const wanted = privateMembers(snap, c.room, edit);
      const changed = !sameSet(wanted, c.members);
      const row = el(doc, "div", "ch-form-actions");
      const save = button(op.kind === "failed" ? "Retry saving members" : "Save members", "button button-primary tc-button tc-button--primary"); save.dataset.key = "pm:save";
      save.disabled = !changed || busy;
      save.addEventListener("click", () => { void saveMembers(c.id, wanted); });
      row.append(save);
      if (memberEdits.has(c.id)) {
        const cancel = button("Discard changes"); cancel.dataset.key = "pm:cancel"; cancel.disabled = busy;
        cancel.addEventListener("click", () => { memberEdits.delete(c.id); memberOps.delete(c.id); renderMembers(); });
        row.append(cancel);
      }
      membersBody.append(row);
    });
    showOp(membersResult, op);
  }

  async function saveMembers(channel: string, wanted: string[]): Promise<void> {
    memberOps.set(channel, { kind: "busy" }); renderMembers();
    try {
      await workspace.setMembers(channel, wanted);
      if (!alive) return;
      memberEdits.delete(channel); memberOps.set(channel, { kind: "done", message: "Members updated. Access was granted or revoked for each change." });
    } catch (error) {
      if (!alive) return;
      memberOps.set(channel, { kind: "failed", message: `Members not fully changed: ${describe(error)} Your choices are kept. Retry to finish granting or revoking access.` });
    }
    if (alive) render();
  }

  // ------------------------------------------------------------ room roster
  function renderRoster(): void {
    const c = current();
    rosterSection.hidden = c === undefined;
    if (c === undefined) { rosterBody.replaceChildren(); rosterResult.replaceChildren(); return; }
    const room = c.room;
    const op = rosterOps.get(room) ?? IDLE;
    const n = names(snap);
    rosterTitle.replaceChildren(doc.createTextNode("Room members · "), bdi(room));
    preserveFocus(rosterBody, () => {
      rosterBody.replaceChildren();
      const saved = roomRoster(snap, room);
      const edit = rosterEdits.get(room) ?? new Set(saved);
      const busy = op.kind === "busy";
      const candidates = [snap.me, ...snap.members.map((m) => m.id).filter((id) => id !== snap.me)];
      rosterBody.append(el(doc, "p", "cr-muted cr-small", "Everyone listed here is in every room-wide channel of this room. Private channels can include only these people."));
      rosterBody.append(choices("Who's in this room", "rm", candidates, (id) => edit.has(id), busy, (id, checked) => {
        const next = new Set(rosterEdits.get(room) ?? roomRoster(snap, room));
        if (checked) next.add(id); else next.delete(id);
        rosterEdits.set(room, next); rosterOps.delete(room); renderRoster();
      }));
      const wanted = rosterOf(snap, edit);
      const removed = saved.filter((id) => !wanted.includes(id));
      if (removed.length > 0) {
        const warn = el(doc, "p", "tc-status tc-status--warning cr-status ch-roster-warning");
        warn.append(doc.createTextNode("Saving removes "));
        removed.forEach((id, i) => { if (i > 0) warn.append(doc.createTextNode(", ")); warn.append(bdi(n.label(id))); });
        warn.append(doc.createTextNode(" from every channel in this room and revokes access to each one."));
        rosterBody.append(warn);
      }
      const changed = !sameSet(wanted, saved);
      const row = el(doc, "div", "ch-form-actions");
      const save = button(op.kind === "failed" ? "Retry saving room members" : "Save room members", "button button-primary tc-button tc-button--primary"); save.dataset.key = "rm:save";
      save.disabled = !changed || busy;
      save.addEventListener("click", () => { void saveRoster(room, wanted); });
      row.append(save);
      if (rosterEdits.has(room)) {
        const cancel = button("Discard changes"); cancel.dataset.key = "rm:cancel"; cancel.disabled = busy;
        cancel.addEventListener("click", () => { rosterEdits.delete(room); rosterOps.delete(room); renderRoster(); });
        row.append(cancel);
      }
      rosterBody.append(row);
    });
    showOp(rosterResult, op);
  }

  async function saveRoster(room: string, wanted: string[]): Promise<void> {
    rosterOps.set(room, { kind: "busy" }); renderRoster();
    try {
      await workspace.setRoomMembers(room, wanted);
      if (!alive) return;
      rosterEdits.delete(room); rosterOps.set(room, { kind: "done", message: "Room members updated. Access was granted or revoked for each change." });
    } catch (error) {
      if (!alive) return;
      rosterOps.set(room, { kind: "failed", message: `Room members not fully changed: ${describe(error)} Your choices are kept. Retry to finish granting or revoking access.` });
    }
    if (alive) render();
  }

  // ------------------------------------------------------------ agents & connections
  on(agentsConnectCta, "click", () => { setView("connections"); agentName.focus(); });

  function renderAgents(): void {
    const n = names(snap);
    const agents = snap.members.filter((m) => m.role === "agent");
    preserveFocus(agentsBody, () => {
      agentsBody.replaceChildren();
      if (agents.length === 0) {
        const empty = el(doc, "li", "ch-feed-empty");
        const iconBox = el(doc, "div", "ch-empty-icon"); iconBox.append(iconSvg(doc, "agents", 22));
        const cta = button("Connect your first agent", "button button-primary tc-button tc-button--primary tc-button--compact");
        cta.addEventListener("click", () => { setView("connections"); agentName.focus(); });
        empty.append(iconBox, el(doc, "p", "ch-empty-title", "No agents connected yet"), el(doc, "p", "cr-muted cr-small", "Connect an agent to let it join rooms and reply to mentions."), cta);
        agentsBody.append(empty);
        return;
      }
      for (const m of agents) {
        const op = agentOps.get(m.id) ?? IDLE;
        const busy = op.kind === "busy";
        const label = n.label(m.id);
        const li = el(doc, "li", "ch-agent");
        const row = el(doc, "div", "ch-agent-row");
        const head = el(doc, "div", "ch-agent-head");
        head.append(
          avatar(m.id, m, label),
          bdi(label, "ch-person-name"),
          el(doc, "span", "cr-muted cr-small tc-badge--mono", short(m.id)),
          el(doc, "span", `tc-badge cr-badge ch-badge--${m.paused ? "paused" : "active"}`, m.paused ? "Paused" : "Active"),
        );
        const actions = el(doc, "div", "ch-agent-actions");
        const pause = button(m.paused ? "Resume" : "Pause"); pause.dataset.key = `pause:${m.id}`; pause.disabled = busy;
        pause.setAttribute("aria-label", `${m.paused ? "Resume" : "Pause"} ${label}`);
        pause.addEventListener("click", () => { removeFailed.delete(m.id); void runAgentOp(m.id, () => workspace.pause(m.id, !m.paused), m.paused ? "Resumed." : "Paused. It can still read its channels."); });
        actions.append(pause);
        if (confirmRemove.has(m.id)) {
          const confirm = button("Confirm remove", "button button-secondary tc-button tc-button--compact ch-danger");
          confirm.dataset.key = `confirm:${m.id}`; confirm.disabled = busy;
          confirm.setAttribute("aria-label", `Confirm removing ${label} from every channel`);
          confirm.addEventListener("click", () => { void runRemove(m.id); });
          const cancel = button("Keep"); cancel.dataset.key = `keep:${m.id}`; cancel.disabled = busy;
          cancel.addEventListener("click", () => { confirmRemove.delete(m.id); renderAgents(); });
          actions.append(confirm, cancel);
          row.append(head, actions);
          li.append(row, el(doc, "p", "cr-muted cr-small", "Removes it from every room and private channel and revokes its access to each one."));
        } else {
          const rm = button(removeFailed.has(m.id) ? "Retry remove" : "Remove", "button button-secondary tc-button tc-button--compact ch-danger");
          rm.dataset.key = `remove:${m.id}`; rm.disabled = busy;
          rm.setAttribute("aria-label", `${removeFailed.has(m.id) ? "Retry removing" : "Remove"} ${label}`);
          rm.addEventListener("click", () => {
            if (removeFailed.has(m.id)) { void runRemove(m.id); return; }
            confirmRemove.add(m.id); renderAgents();
            agentsBody.querySelector<HTMLElement>(`[data-key="confirm:${m.id}"]`)?.focus();
          });
          actions.append(rm);
          row.append(head, actions);
          li.append(row);
        }
        const statusHost = el(doc, "div", "ch-result"); showOp(statusHost, op);
        li.append(statusHost);
        agentsBody.append(li);
      }
    });
  }

  async function runAgentOp(id: string, task: () => Promise<void>, doneText?: string): Promise<void> {
    agentOps.set(id, { kind: "busy" }); renderAgents();
    try {
      await task();
      if (!alive) return;
      removeFailed.delete(id);
      if (doneText === undefined) agentOps.delete(id);
      else agentOps.set(id, { kind: "done", message: doneText });
    } catch (error) {
      if (alive) agentOps.set(id, { kind: "failed", message: describe(error) });
    }
    if (alive) render();
  }

  async function runRemove(id: string): Promise<void> {
    agentOps.set(id, { kind: "busy" }); renderAgents();
    try {
      await workspace.removeAgent(id);
      if (!alive) return;
      confirmRemove.delete(id); removeFailed.delete(id); agentOps.delete(id);
    } catch (error) {
      if (!alive) return;
      confirmRemove.delete(id); removeFailed.add(id);
      agentOps.set(id, { kind: "failed", message: `Not fully removed: ${describe(error)} Retry to finish revoking access.` });
    }
    if (alive) render();
  }

  on(copyCommand, "click", () => {
    copyWithFallback(CONNECT_COMMAND).then(
      () => { if (alive) showOp(connectResult, { kind: "done", message: "Command copied." }); },
      () => {
        if (!alive) return;
        const range = doc.createRange(); range.selectNodeContents(connectCommand);
        const selection = doc.getSelection(); selection?.removeAllRanges(); selection?.addRange(range);
        showOp(connectResult, { kind: "failed", message: "Couldn't copy. The command is selected: copy it with your keyboard." });
      },
    );
  });

  on(connectButton, "click", () => { void connectAgent(); });
  async function connectAgent(): Promise<void> {
    const name = agentName.value.trim();
    const raw = invitation.value.trim();
    if (plainLineProblem(name, MAX_NAME) !== undefined) { showOp(connectResult, { kind: "failed", message: "Give the agent a name (one line, up to 60 characters)." }); agentName.focus(); return; }
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { parsed = undefined; }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) { showOp(connectResult, { kind: "failed", message: "That isn't an agent invitation. Paste the JSON the connect command printed." }); invitation.focus(); return; }
    connectButton.disabled = true; showOp(connectResult, { kind: "busy" });
    try {
      await workspace.addAgent(name, raw);
      if (!alive) return;
      agentName.value = ""; invitation.value = ""; selectedAgent.textContent = "";
      showOp(connectResult, { kind: "done", message: `${name} is connected and joined Home. Add it to other rooms from their member lists.` });
    } catch (error) {
      if (!alive) return;
      showOp(connectResult, { kind: "failed", message: `Not connected: ${describe(error)}` });
    } finally { if (alive) connectButton.disabled = false; }
  }

  // ------------------------------------------------------------ create room / channel
  on(newRoomCreate, "click", () => { void createRoom(); });
  on<KeyboardEvent>(newRoomName, "keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); void createRoom(); } });
  async function createRoom(): Promise<void> {
    const room = newRoomName.value.trim();
    if (plainLineProblem(room, MAX_NAME) !== undefined) { showOp(newRoomResult, { kind: "failed", message: "Name the room (one line, up to 60 characters)." }); newRoomName.focus(); return; }
    if (snap.channels.some((c) => c.room === room)) { showOp(newRoomResult, { kind: "failed", message: "There's already a room with that name." }); newRoomName.focus(); return; }
    newRoomCreate.disabled = true; showOp(newRoomResult, { kind: "busy" });
    try {
      const id = await workspace.createChannel(room, "general", "room", rosterOf(snap, newRoomMembers));
      if (!alive) return;
      newRoomName.value = ""; newRoomMembers.clear(); renderNewRoom(); showOp(newRoomResult, IDLE); newRoom.open = false;
      activeView = "channel";
      if (snap.channels.some((c) => c.id === id)) select(id, true); else { pendingSelect = id; }
    } catch (error) { if (alive) showOp(newRoomResult, { kind: "failed", message: `Room not created: ${describe(error)}` }); }
    finally { if (alive) newRoomCreate.disabled = false; }
  }
  let pendingSelect: string | undefined;
  function renderNewRoom(): void {
    const others = snap.members.map((m) => m.id).filter((id) => id !== snap.me);
    preserveFocus(newRoomPeople, () => {
      const box = choices("Members", "nrm", [snap.me, ...others], (id) => newRoomMembers.has(id), false, (id, on) => { if (on) newRoomMembers.add(id); else newRoomMembers.delete(id); });
      newRoomPeople.replaceChildren(...box.childNodes);
    });
    newRoomPeople.hidden = others.length === 0;
  }

  const syncVisibility = (): void => { newChannelPeople.hidden = !visPrivate.checked; };
  on(visRoom, "change", syncVisibility); on(visPrivate, "change", syncVisibility);
  function renderNewChannel(): void {
    const c = current();
    newChannel.hidden = c === undefined;
    newChannelRoom.replaceChildren();
    if (c === undefined) return;
    newChannelRoom.append(doc.createTextNode("In "), bdi(c.room));
    if (newChannelFor !== c.room) { newChannelFor = c.room; newChannelMembers.clear(); }
    const roster = roomRoster(snap, c.room);
    preserveFocus(newChannelPeople, () => {
      const box = choices("Members (from this room)", "ncm", roster, (id) => newChannelMembers.has(id), false, (id, on) => { if (on) newChannelMembers.add(id); else newChannelMembers.delete(id); });
      newChannelPeople.replaceChildren(...box.childNodes);
      if (roster.length <= 1) newChannelPeople.append(el(doc, "p", "cr-muted cr-small", "Only you are in this room. Add room members to invite others."));
    });
  }
  on(newChannelCreate, "click", () => { void createChannel(); });
  on<KeyboardEvent>(channelName, "keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); void createChannel(); } });
  async function createChannel(): Promise<void> {
    const c = current(); if (c === undefined) return;
    const name = channelSlug(channelName.value);
    if (name === undefined) { showOp(newChannelResult, { kind: "failed", message: "Use letters, numbers and dashes (up to 40)." }); channelName.focus(); return; }
    if (snap.channels.some((x) => x.room === c.room && x.name === name)) { showOp(newChannelResult, { kind: "failed", message: `#${name} already exists in this room.` }); channelName.focus(); return; }
    const visibility = visPrivate.checked ? "private" : "room";
    const members = visibility === "private" ? privateMembers(snap, c.room, newChannelMembers) : roomRoster(snap, c.room);
    newChannelCreate.disabled = true; showOp(newChannelResult, { kind: "busy" });
    try {
      const id = await workspace.createChannel(c.room, name, visibility, members);
      if (!alive) return;
      channelName.value = ""; newChannelMembers.clear(); visRoom.checked = true; syncVisibility(); showOp(newChannelResult, IDLE); newChannel.open = false;
      activeView = "channel";
      if (snap.channels.some((x) => x.id === id)) select(id, true); else pendingSelect = id;
    } catch (error) { if (alive) showOp(newChannelResult, { kind: "failed", message: `Channel not created: ${describe(error)}` }); }
    finally { if (alive) newChannelCreate.disabled = false; }
  }

  // ------------------------------------------------------------ navigation, mobile
  on(navActivity, "click", () => setView("activity"));
  on(navAgents, "click", () => setView("agents"));
  on(navConnections, "click", () => setView("connections"));

  on(sidebarToggle, "click", () => {
    const open = !sidebar.classList.contains("ch-sidebar--open");
    sidebar.classList.toggle("ch-sidebar--open", open); sidebarToggle.setAttribute("aria-expanded", String(open));
    if (open) sidebar.querySelector<HTMLElement>("[aria-current=page], .ch-channel")?.focus();
  });
  on<KeyboardEvent>(shell, "keydown", (e) => {
    if (e.key === "Escape" && sidebar.classList.contains("ch-sidebar--open")) { sidebar.classList.remove("ch-sidebar--open"); sidebarToggle.setAttribute("aria-expanded", "false"); sidebarToggle.focus(); return; }
    if (!e.altKey || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
    const ordered = roomsOf(snap.channels).flatMap((r) => r.channels.map((c) => c.id));
    if (ordered.length === 0) return;
    e.preventDefault();
    const at = selected === undefined ? -1 : ordered.indexOf(selected);
    const next = ordered[(at + (e.key === "ArrowDown" ? 1 : ordered.length - 1) + ordered.length) % ordered.length];
    if (next !== undefined) { activeView = "channel"; select(next, true); }
  });

  // ------------------------------------------------------------ render
  function render(): void {
    if (!alive) return;
    if (pendingSelect !== undefined && channelById(pendingSelect) !== undefined) { const id = pendingSelect; pendingSelect = undefined; select(id, true); return; }
    if (current() === undefined) {
      const first = roomsOf(snap.channels)[0]?.channels[0];
      if (selected !== undefined) { drafts.delete(selected); input.value = ""; }
      selected = first?.id;
      if (first !== undefined) input.value = draftFor(first.id).text;
    }
    newRoom.open = newRoom.open || snap.channels.length === 0;
    const c = current();
    channelView.hidden = activeView !== "channel";
    activityView.hidden = activeView !== "activity";
    agentsView.hidden = activeView !== "agents";
    connectionsView.hidden = activeView !== "connections";
    const showDrawer = drawerOpen && activeView === "channel" && c !== undefined;
    panel.hidden = !showDrawer;
    shell.dataset.drawer = showDrawer ? "open" : "closed";

    // The feed marks the visible channel's posts seen, so the room list's unread counts come after it.
    pruneEdits();
    renderTopbar();
    renderHeader(); renderConnection(); renderChecklist(); renderFeed();
    renderActivity();
    renderSidebar(); renderComposer();
    syncDrawerTabs(); renderAbout(); renderMembers(); renderRoster(); renderNewRoom(); renderNewChannel(); renderAgents();
    if (!picker.hidden) openPicker();
  }

  const unsubscribe = workspace.subscribe((next) => { if (!alive) return; snap = next; render(); });
  render();

  return () => {
    if (!alive) return;
    alive = false;
    unsubscribe();
    for (const off of cleanups) off();
    root.replaceChildren();
  };
}
