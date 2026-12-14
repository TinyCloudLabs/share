import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Channel, Member, Post, Snapshot, Workspace } from "@tinycloud/courier-channels";
import { CONNECT_COMMAND, channelSlug, mountChannels, privateMembers, roomRoster, roomsOf, taskState } from "../../src/courier/channels-screen.ts";

const ME = "did:key:z6MkOwner000000000000000000000000000000000ME0001";
const BOT = "did:key:z6MkAgent000000000000000000000000000000000BOT001";
const BOT2 = "did:key:z6MkAgent000000000000000000000000000000000BOT002";
const STRANGER = "did:key:z6MkStranger0000000000000000000000000000000XYZ9";
const MARKUP = "<img src=x onerror=\"window.__pwned=1\"><script>window.__pwned=1</script>";

const owner: Member = { id: ME, name: "Sam", role: "human", paused: false };
const bot: Member = { id: BOT, name: "Hunter", role: "agent", paused: false };
const bot2: Member = { id: BOT2, name: "Hunter", role: "agent", paused: false };
const general: Channel = { id: "c-general", room: "Launch", name: "general", visibility: "room", members: [ME, BOT, BOT2] };
const topic: Channel = { id: "c-docs", room: "Launch", name: "docs", visibility: "room", members: [ME, BOT, BOT2] };
const secret: Channel = { id: "c-secret", room: "Launch", name: "secret", visibility: "private", members: [ME, BOT] };

interface Call { method: string; args: unknown[] }
interface Fake extends Workspace { calls: Call[]; emit(next: Partial<Snapshot>): void; listeners: number; fail: Set<string>; state: Snapshot }

function fakeWorkspace(initial: Partial<Snapshot> = {}): Fake {
  let state: Snapshot = { me: ME, members: [owner], channels: [], messages: [], connected: true, pending: 0, ...initial };
  const listeners = new Set<(s: Snapshot) => void>();
  const calls: Call[] = [];
  const fail = new Set<string>();
  const record = async (method: string, ...args: unknown[]): Promise<void> => {
    calls.push({ method, args });
    if (fail.has(method)) throw new Error(`${method} refused by the replica`);
  };
  let nextId = 0;
  const fake: Fake = {
    calls, fail,
    get state() { return state; },
    get listeners() { return listeners.size; },
    emit(next) { state = { ...state, ...next }; for (const l of listeners) l(state); },
    snapshot: () => state,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    addAgent: (name, invitation) => record("addAgent", name, invitation),
    removeAgent: (id) => record("removeAgent", id),
    pause: (id, paused) => record("pause", id, paused),
    async createChannel(room, name, visibility, members) {
      await record("createChannel", room, name, visibility, members);
      nextId += 1; const id = `new-${nextId}`;
      fake.emit({ channels: [...state.channels, { id, room, name, visibility, members }] });
      return id;
    },
    setMembers: (channel, members) => record("setMembers", channel, members),
    async setRoomMembers(room, members) {
      await record("setRoomMembers", room, members);
      fake.emit({ channels: state.channels.map((c) => (c.room !== room ? c : c.visibility === "room" ? { ...c, members } : { ...c, members: c.members.filter((id) => members.includes(id)) })) });
    },
    send: (channel, text, mentions, replyTo) => record("send", channel, text, mentions, ...(replyTo === undefined ? [] : [replyTo])),
    refresh: () => record("refresh"),
    close: () => { calls.push({ method: "close", args: [] }); },
  };
  return fake;
}

const post = (id: string, over: Partial<Post> = {}): Post => ({ id, channel: general.id, sender: BOT, text: `message ${id}`, at: Date.parse("2026-12-11T10:00:00Z") + Number(id.replace(/\D/g, "") || 0) * 1000, mentions: [], ...over });
const populated = (over: Partial<Snapshot> = {}): Partial<Snapshot> => ({ members: [owner, bot, bot2], channels: [secret, topic, general], messages: [post("p1", { sender: ME, mentions: [BOT] }), post("p2", { sender: BOT })], ...over });

let root: HTMLElement;
let unmount: (() => void) | undefined;
const $ = <T extends Element = HTMLElement>(selector: string): T => { const node = root.querySelector<T>(selector); if (node === null) throw new Error(`missing ${selector}`); return node; };
const $$ = <T extends Element = HTMLElement>(selector: string): T[] => [...root.querySelectorAll<T>(selector)];
const buttonNamed = (text: string, scope: ParentNode = root): HTMLButtonElement => {
  const found = [...scope.querySelectorAll<HTMLButtonElement>("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent ?? "").trim() === text || b.textContent?.trim() === text);
  if (found === undefined) throw new Error(`no button ${text}`);
  return found;
};
const channelButton = (id: string): HTMLButtonElement => $<HTMLButtonElement>(`.ch-channel[data-channel="${id}"]`);
const input = (): HTMLTextAreaElement => $<HTMLTextAreaElement>(".ch-input");
const type = (field: HTMLInputElement | HTMLTextAreaElement, value: string): void => {
  field.value = value; field.setSelectionRange(value.length, value.length); field.dispatchEvent(new Event("input", { bubbles: true }));
};
const key = (target: HTMLElement, k: string, init: KeyboardEventInit = {}): void => { target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init })); };
const mount = (fake: Fake): void => { unmount = mountChannels(root, fake); };

beforeEach(() => { root = document.createElement("div"); document.body.append(root); });
afterEach(() => { unmount?.(); unmount = undefined; root.remove(); delete (window as unknown as Record<string, unknown>).__pwned; });

describe("pure helpers", () => {
  it("orders #general first, then room-wide topics, then private channels", () => {
    const rooms = roomsOf([secret, topic, general, { ...general, id: "x", room: "Alpha" }]);
    expect(rooms.map((r) => r.room)).toEqual(["Alpha", "Launch"]);
    expect(rooms[1]?.channels.map((c) => c.name)).toEqual(["general", "docs", "secret"]);
  });
  it("takes each room's roster from its own #general and keeps private members inside it, owner always included", () => {
    const home: Channel = { id: "h-general", room: "Home", name: "general", visibility: "room", members: [BOT2, ME] };
    const snap: Snapshot = { me: ME, members: [owner, bot, bot2], channels: [general, { ...topic, members: [ME] }, home], messages: [], connected: true, pending: 0 };
    expect(roomRoster(snap, "Launch")).toEqual([ME, BOT, BOT2]);
    expect(roomRoster(snap, "Home")).toEqual([ME, BOT2]);
    expect(roomRoster(snap, "Nowhere")).toEqual([ME]);
    expect(roomRoster({ ...snap, channels: [{ ...general, members: [BOT, STRANGER] }] }, "Launch")).toEqual([ME, BOT]);
    expect(privateMembers(snap, "Launch", [BOT2, STRANGER, BOT2])).toEqual([ME, BOT2]);
    expect(privateMembers(snap, "Home", [BOT, BOT2])).toEqual([ME, BOT2]);
    expect(privateMembers(snap, "Launch", [])).toEqual([ME]);
  });
  it("normalises channel names and refuses empty ones", () => {
    expect(channelSlug("  #Release Notes!! ")).toBe("release-notes");
    expect(channelSlug("@@@")).toBeUndefined();
    expect(channelSlug("a".repeat(41))).toBeUndefined();
  });
  it("labels A2A task states and fails closed on unknown ones", () => {
    expect(taskState("TASK_STATE_INPUT_REQUIRED")).toEqual({ label: "Needs your input", tone: "attention" });
    expect(taskState("completed").label).toBe("Done");
    expect(taskState("exploded")).toEqual({ label: "Unknown state", tone: "neutral" });
  });
});

describe("first run", () => {
  it("shows the progress checklist and creates a room whose #general starts with only the owner", async () => {
    const fake = fakeWorkspace({ members: [owner, bot] });
    mount(fake);
    expect($(".ch-title").textContent).toBe("Create your first room");
    expect($<HTMLDetailsElement>(".ch-new-room").open).toBe(true);
    expect($$(".ch-step").map((s) => s.textContent)).toEqual(["○ Create a room (to do)", "✓ Connect an agent (done)", "○ Send a message that mentions it (to do)", "○ Your agent replies (to do)"]);
    expect(root.querySelector<HTMLFormElement>(".ch-composer")!.hidden).toBe(true);

    const name = $<HTMLInputElement>(".ch-new-room input");
    buttonNamed("Create room").click();
    expect($(".ch-new-room [role=alert]").textContent).toContain("Name the room");
    expect(fake.calls).toEqual([]);

    name.value = "Launch";
    buttonNamed("Create room").click();
    await vi.waitFor(() => expect($(".ch-title").textContent).toBe("#general"));
    expect(fake.calls[0]).toEqual({ method: "createChannel", args: ["Launch", "general", "room", [ME]] });
    expect(document.activeElement).toBe(input());
  });

  it("hides the checklist once an agent has replied", () => {
    const fake = fakeWorkspace(populated({ messages: [post("p1", { sender: ME })] }));
    mount(fake);
    expect($(".ch-checklist").hidden).toBe(false);
    fake.emit({ messages: [post("p1", { sender: ME }), post("p2", { sender: BOT })] });
    expect($(".ch-checklist").hidden).toBe(true);
  });
});

describe("room list and feed", () => {
  it("lists channels with locks for private ones and selects #general", () => {
    mount(fakeWorkspace(populated()));
    expect($$(".ch-channel").map((b) => b.textContent)).toEqual(["#general", "#docs", "secret, private"]);
    expect(channelButton(secret.id).querySelector(".ch-channel-icon svg")).not.toBeNull();
    expect(channelButton(general.id).getAttribute("aria-current")).toBe("page");
    expect($(".ch-room-name").textContent).toBe("Launch");
  });

  it("counts unread messages and mentions in other channels and clears them when opened", () => {
    const fake = fakeWorkspace(populated());
    mount(fake);
    fake.emit({ messages: [...fake.state.messages, post("p3", { channel: topic.id }), post("p4", { channel: topic.id, mentions: [ME] })] });
    const docs = channelButton(topic.id);
    expect(docs.classList.contains("ch-channel--unread")).toBe(true);
    expect(docs.querySelector("[aria-label='2 unread']")?.textContent).toBe("2");
    expect(docs.querySelector("[aria-label='1 mentioning you']")?.textContent).toBe("@1");
    docs.click();
    expect(channelButton(topic.id).querySelector(".ch-count")).toBeNull();
    expect($$(".ch-post").map((p) => p.dataset.post)).toEqual(["p3", "p4"]);
    expect($(".ch-post--mention").dataset.post).toBe("p4");
  });

  it("renders hostile text and names as text, with verified, owner, agent and unknown sender marks", () => {
    const evil: Member = { id: BOT, name: MARKUP, role: "agent", paused: false };
    const fake = fakeWorkspace(populated({
      members: [owner, evil, bot2, { ...bot2, id: STRANGER.replace("XYZ9", "DUP9"), name: "Hunter" }],
      messages: [post("p1", { sender: BOT, text: MARKUP }), post("p2", { sender: STRANGER }), post("p3", { sender: ME, text: "hi" }), post("p4", { sender: BOT2 })],
    }));
    mount(fake);
    expect(root.querySelector("img, script")).toBeNull();
    expect((window as unknown as Record<string, unknown>).__pwned).toBeUndefined();
    const posts = $$(".ch-post");
    expect(posts[0]!.querySelector(".ch-text")!.textContent).toBe(MARKUP);
    expect(posts[0]!.querySelector(".ch-post-sender")!.textContent).toBe(MARKUP);
    expect(posts[0]!.querySelector(".ch-badge--agent")).not.toBeNull();
    expect(posts[0]!.querySelector(".ch-badge--verified")).not.toBeNull();
    expect(posts[1]!.querySelector(".ch-post-sender")!.textContent).toBe(`Unknown sender ${STRANGER.slice(-6)}`);
    expect(posts[1]!.querySelector(".ch-badge--unknown")!.textContent).toBe("Unknown device");
    expect(posts[1]!.querySelector(".ch-badge--verified")).toBeNull();
    expect(posts[2]!.querySelector(".ch-post-sender")!.textContent).toBe("Sam (you)");
    expect(posts[2]!.querySelector(".ch-badge--owner")!.textContent).toBe("Owner");
    // Two agents both called "Hunter" are told apart by their device id.
    expect(posts[3]!.querySelector(".ch-post-sender")!.textContent).toBe(`Hunter · ${BOT2.slice(-6)}`);
  });

  it("shows tasks with their state and artifacts as plain text", () => {
    const fake = fakeWorkspace(populated({ messages: [post("p1", { task: { id: "task-0001", state: "TASK_STATE_WORKING", contextId: "ctx" } })] }));
    mount(fake);
    expect($(".ch-task-state").textContent).toBe("Working");
    fake.emit({ messages: [post("p1", { task: { id: "task-0001", state: "TASK_STATE_COMPLETED", contextId: "ctx", artifacts: [{ name: "report.md", text: MARKUP }] } })] });
    expect($$(".ch-post")).toHaveLength(1);
    expect($(".ch-task-state").textContent).toBe("Done");
    expect($(".ch-artifact summary").textContent).toBe("Artifact: report.md");
    expect($(".ch-artifact-text").textContent).toBe(MARKUP);
    expect(root.querySelector("img")).toBeNull();
  });

  it("keeps existing post nodes on append, and offers a jump when the reader has scrolled up", () => {
    const fake = fakeWorkspace(populated());
    mount(fake);
    const first = $(".ch-post");
    const feed = $(".ch-feed");
    Object.defineProperty(feed, "scrollHeight", { configurable: true, value: 2000 });
    Object.defineProperty(feed, "clientHeight", { configurable: true, value: 300 });
    feed.scrollTop = 100;
    fake.emit({ messages: [...fake.state.messages, post("p9")] });
    expect($(".ch-post")).toBe(first);
    expect($(".ch-jump").hidden).toBe(false);
    expect($(".ch-jump").textContent).toBe("1 new message ↓");
    expect(feed.scrollTop).toBe(100);
    $(".ch-jump").click();
    expect(feed.scrollTop).toBe(2000);
    expect($(".ch-jump").hidden).toBe(true);
  });

  it("reports offline and pending sends", () => {
    const fake = fakeWorkspace(populated({ connected: false, pending: 2 }));
    mount(fake);
    expect($(".ch-connection [role=alert]").textContent).toBe("Offline. 2 messages are waiting to send.");
    fake.emit({ connected: true, pending: 1 });
    expect($(".ch-connection").textContent).toBe("Sending 1 message…");
    fake.emit({ pending: 0 });
    expect($(".ch-connection").textContent).toBe("");
  });

  it("moves between channels with Alt+Arrow keys", () => {
    mount(fakeWorkspace(populated()));
    key(input(), "ArrowDown", { altKey: true });
    expect($(".ch-title").textContent).toBe("#docs");
    key(input(), "ArrowUp", { altKey: true });
    key(input(), "ArrowUp", { altKey: true });
    expect($(".ch-title").textContent).toBe("secret");
    expect($(".ch-title svg")).not.toBeNull();
  });
});

describe("composer", () => {
  it("keeps typing and focus through live updates and never leaks a draft into another channel", () => {
    const fake = fakeWorkspace(populated());
    mount(fake);
    const field = input();
    field.focus();
    type(field, "half a thought");
    fake.emit({ messages: [...fake.state.messages, post("p3")] });
    expect(input()).toBe(field);
    expect(field.value).toBe("half a thought");
    expect(document.activeElement).toBe(field);

    channelButton(topic.id).click();
    expect(field.value).toBe("");
    type(field, "docs draft");
    channelButton(general.id).click();
    expect(field.value).toBe("half a thought");
    channelButton(topic.id).click();
    expect(field.value).toBe("docs draft");
  });

  it("mentions by stable id through the picker and sends on Enter", async () => {
    const fake = fakeWorkspace(populated());
    mount(fake);
    const field = input();
    field.focus();
    type(field, "ping @hun");
    expect($(".ch-picker").hidden).toBe(false);
    const options = $$("[role=option]");
    expect(options.map((o) => o.textContent)).toEqual([`Hunter · ${BOT.slice(-6)} · agent`, `Hunter · ${BOT2.slice(-6)} · agent`]);
    key(field, "ArrowDown");
    expect(field.getAttribute("aria-activedescendant")).toBe(options[1]!.id);
    key(field, "Enter");
    expect(field.value).toBe("ping @Hunter ");
    expect(fake.calls).toEqual([]);
    expect($(".ch-targets").textContent).toContain(`@Hunter · ${BOT2.slice(-6)}`);
    type(field, `${field.value}please review`);
    key(field, "Enter");
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
    expect(fake.calls[0]).toEqual({ method: "send", args: [general.id, "ping @Hunter please review", [BOT2]] });
    await vi.waitFor(() => expect(field.value).toBe(""));
    expect($(".ch-targets").hidden).toBe(true);
  });

  it("lets the owner drop a mention target before sending", async () => {
    const fake = fakeWorkspace(populated());
    mount(fake);
    const field = input();
    buttonNamed("@ Mention").click();
    expect(field.value).toBe("@");
    key(field, "Enter");
    buttonNamed(`Remove mention of Hunter · ${BOT.slice(-6)}`).click();
    type(field, `${field.value}fyi`);
    buttonNamed("Send").click();
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
    expect(fake.calls[0]!.args[2]).toEqual([]);
  });

  it("replies with a preview, mentions the author, and Escape cancels", async () => {
    const fake = fakeWorkspace(populated());
    mount(fake);
    const target = $$(".ch-post")[1]!;
    buttonNamed(`Reply to Hunter · ${BOT.slice(-6)}`, target).click();
    expect($(".ch-reply").hidden).toBe(false);
    expect($(".ch-reply-text").textContent).toBe(`Replying to Hunter · ${BOT.slice(-6)}: message p2`);
    expect(document.activeElement).toBe(input());
    key(input(), "Escape");
    expect($(".ch-reply").hidden).toBe(true);
    buttonNamed(`Reply to Hunter · ${BOT.slice(-6)}`, target).click();
    type(input(), "on it");
    key(input(), "Enter");
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
    expect(fake.calls[0]).toEqual({ method: "send", args: [general.id, "on it", [BOT], "p2"] });
    fake.emit({ messages: [...fake.state.messages, post("p3", { sender: ME, text: "on it", replyTo: "p2" })] });
    expect($('[data-post="p3"] .ch-quote').textContent).toBe(`↪ Hunter · ${BOT.slice(-6)}: message p2`);
  });

  it("keeps the message and explains when sending fails", async () => {
    const fake = fakeWorkspace(populated());
    fake.fail.add("send");
    mount(fake);
    type(input(), "important");
    key(input(), "Enter");
    await vi.waitFor(() => expect($(".ch-composer [role=alert]").textContent).toBe("Not sent: send refused by the replica Your message is still here."));
    expect(input().value).toBe("important");
    expect($<HTMLButtonElement>(".ch-composer button[type=submit]").disabled).toBe(false);
  });

  it("does not send an empty message or let a channel it isn't in be written to", () => {
    const fake = fakeWorkspace(populated({ channels: [general, { ...secret, members: [BOT] }] }));
    mount(fake);
    key(input(), "Enter");
    expect($(".ch-composer [role=alert]").textContent).toBe("Write a message first.");
    channelButton(secret.id).click();
    expect(input().disabled).toBe(true);
    expect(fake.calls).toEqual([]);
  });
});

describe("managing the workspace", () => {
  it("shows actual members and edits a private channel, always keeping the owner", async () => {
    const fake = fakeWorkspace(populated());
    mount(fake);
    channelButton(secret.id).click();
    expect($$(".ch-people .ch-person-name").map((n) => n.textContent)).toEqual(["Sam (you)", `Hunter · ${BOT.slice(-6)}`]);
    const boxes = $$<HTMLInputElement>(".ch-members input[type=checkbox]");
    expect(boxes.map((b) => [b.checked, b.disabled])).toEqual([[true, true], [true, false], [false, false]]);
    const save = (): HTMLButtonElement => buttonNamed("Save members");
    expect(save().disabled).toBe(true);
    boxes[2]!.click();
    $$<HTMLInputElement>(".ch-members input[type=checkbox]")[1]!.click();
    save().click();
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
    expect(fake.calls[0]).toEqual({ method: "setMembers", args: [secret.id, [ME, BOT2]] });
    await vi.waitFor(() => expect($(".ch-members").nextElementSibling!.textContent).toBe("Members updated. Access was granted or revoked for each change."));
  });

  it("explains room-wide membership instead of offering per-channel edits", () => {
    mount(fakeWorkspace(populated()));
    expect($(".ch-members").textContent).toContain("Room-wide: everyone on this room's member list below.");
    expect(root.querySelector(".ch-members input")).toBeNull();
  });

  it("creates a private channel with the owner plus only the people chosen", async () => {
    const fake = fakeWorkspace(populated());
    mount(fake);
    const form = $<HTMLDetailsElement>(".ch-new-channel");
    form.open = true;
    $<HTMLInputElement>(".ch-new-channel input[type=text], .ch-new-channel input:not([type])").value = "Ops Room";
    const privateRadio = $$<HTMLInputElement>(".ch-new-channel input[type=radio]")[1]!;
    privateRadio.click();
    const people = $$<HTMLInputElement>(".ch-new-channel fieldset:not([hidden]) input[type=checkbox]");
    expect(people.map((b) => b.checked)).toEqual([true, false, false]);
    people[1]!.click();
    fake.emit({ pending: 0 });
    expect($$<HTMLInputElement>(".ch-new-channel input[type=checkbox]")[1]!.checked).toBe(true);
    buttonNamed("Create channel").click();
    await vi.waitFor(() => expect($(".ch-title").textContent).toBe("ops-room"));
    expect($(".ch-title svg")).not.toBeNull();
    expect(fake.calls[0]).toEqual({ method: "createChannel", args: ["Launch", "ops-room", "private", [ME, BOT]] });
  });

  it("refuses a duplicate channel name in the same room", () => {
    const fake = fakeWorkspace(populated());
    mount(fake);
    $<HTMLInputElement>(".ch-new-channel input:not([type])").value = "#Docs";
    buttonNamed("Create channel").click();
    expect($(".ch-new-channel [role=alert]").textContent).toBe("#docs already exists in this room.");
    expect(fake.calls).toEqual([]);
  });

  it("connects an agent from a pasted invitation, failing closed on anything that isn't JSON", async () => {
    const fake = fakeWorkspace(populated({ members: [owner], messages: [] }));
    mount(fake);
    expect($(".ch-command").textContent).toBe(CONNECT_COMMAND);
    expect($<HTMLDetailsElement>(".ch-connect").open).toBe(true);
    const [name, invite] = [$<HTMLInputElement>(".ch-connect input"), $<HTMLTextAreaElement>(".ch-invitation")];
    name.value = "Hunter"; invite.value = "not json";
    buttonNamed("Connect agent").click();
    expect($(".ch-connect [role=alert]").textContent).toContain("isn't an agent invitation");
    invite.value = "[1,2]";
    buttonNamed("Connect agent").click();
    expect(fake.calls).toEqual([]);
    name.value = " ";
    invite.value = '{"v":1,"did":"did:key:z"}';
    buttonNamed("Connect agent").click();
    expect($(".ch-connect [role=alert]").textContent).toContain("Give the agent a name");
    name.value = "Hunter";
    buttonNamed("Connect agent").click();
    await vi.waitFor(() => expect(fake.calls).toEqual([{ method: "addAgent", args: ["Hunter", '{"v":1,"did":"did:key:z"}'] }]));
    await vi.waitFor(() => expect(invite.value).toBe(""));
    expect(name.value).toBe("");
  });

  it("shows why connecting failed and keeps what was pasted", async () => {
    const fake = fakeWorkspace(populated());
    fake.fail.add("addAgent");
    mount(fake);
    $<HTMLInputElement>(".ch-connect input").value = "Scout";
    $<HTMLTextAreaElement>(".ch-invitation").value = "{}";
    buttonNamed("Connect agent").click();
    await vi.waitFor(() => expect($(".ch-connect [role=alert]").textContent).toBe("Not connected: addAgent refused by the replica"));
    expect($<HTMLTextAreaElement>(".ch-invitation").value).toBe("{}");
  });

  it("copies the connect command", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    mount(fakeWorkspace(populated()));
    buttonNamed("Copy command").click();
    await vi.waitFor(() => expect($(".ch-connect").textContent).toContain("Command copied."));
    expect(writeText).toHaveBeenCalledWith(CONNECT_COMMAND);
  });

  it("pauses, resumes and removes agents, removal only after confirming", async () => {
    const fake = fakeWorkspace(populated());
    mount(fake);
    const label = `Hunter · ${BOT.slice(-6)}`;
    buttonNamed(`Pause ${label}`).click();
    await vi.waitFor(() => expect(fake.calls).toEqual([{ method: "pause", args: [BOT, true] }]));
    fake.emit({ members: [owner, { ...bot, paused: true }, bot2] });
    expect($(".ch-agent .ch-badge--paused").textContent).toBe("Paused");
    buttonNamed(`Resume ${label}`).click();
    await vi.waitFor(() => expect(fake.calls[1]).toEqual({ method: "pause", args: [BOT, false] }));

    buttonNamed(`Remove ${label}`).click();
    expect(fake.calls).toHaveLength(2);
    buttonNamed("Keep").click();
    buttonNamed(`Remove ${label}`).click();
    const confirm = buttonNamed(`Confirm removing ${label} from every channel`);
    expect(document.activeElement === confirm || document.activeElement === document.body).toBe(true);
    confirm.click();
    await vi.waitFor(() => expect(fake.calls[2]).toEqual({ method: "removeAgent", args: [BOT] }));
  });

  it("shows agent action failures next to that agent", async () => {
    const fake = fakeWorkspace(populated());
    fake.fail.add("pause");
    mount(fake);
    buttonNamed(`Pause Hunter · ${BOT2.slice(-6)}`).click();
    await vi.waitFor(() => expect($$(".ch-agent")[1]!.querySelector("[role=alert]")!.textContent).toBe("pause refused by the replica"));
    expect($$(".ch-agent")[0]!.querySelector("[role=alert]")).toBeNull();
  });

  it("falls back to another channel when the selected one disappears", () => {
    const fake = fakeWorkspace(populated());
    mount(fake);
    channelButton(secret.id).click();
    type(input(), "secret draft");
    fake.emit({ channels: [general, topic] });
    expect($(".ch-title").textContent).toBe("#general");
    expect(input().value).toBe("");
  });
});

describe("room rosters", () => {
  const homeGeneral: Channel = { id: "h-general", room: "Home", name: "general", visibility: "room", members: [ME] };
  const rosterBoxes = (): HTMLInputElement[] => $$<HTMLInputElement>(".ch-roster input[type=checkbox]");
  const rosterState = (): [string, boolean][] => rosterBoxes().map((b) => [b.value, b.checked]);
  const box = (scope: string, id: string): HTMLInputElement => $<HTMLInputElement>(`${scope} input[value="${id}"]`);

  it("edits each room's roster independently and keeps unsaved edits across updates and room switches", async () => {
    const fake = fakeWorkspace(populated({ channels: [secret, topic, general, homeGeneral] }));
    mount(fake);
    channelButton(homeGeneral.id).click();
    expect($(".ch-roster-section h3").textContent).toBe("Room members · Home");
    expect(rosterState()).toEqual([[ME, true], [BOT, false], [BOT2, false]]);
    expect(box(".ch-roster", ME).disabled).toBe(true);
    box(".ch-roster", BOT).click();
    fake.emit({ pending: 0 });
    expect(box(".ch-roster", BOT).checked).toBe(true);

    channelButton(general.id).click();
    expect(rosterState()).toEqual([[ME, true], [BOT, true], [BOT2, true]]);
    expect(buttonNamed("Save room members").disabled).toBe(true);
    box(".ch-roster", BOT2).click();
    expect($(".ch-roster-warning").textContent).toContain(`Saving removes Hunter · ${BOT2.slice(-6)} from every channel in this room`);

    channelButton(homeGeneral.id).click();
    expect(rosterState()).toEqual([[ME, true], [BOT, true], [BOT2, false]]);
    buttonNamed("Save room members").click();
    await vi.waitFor(() => expect(fake.calls).toEqual([{ method: "setRoomMembers", args: ["Home", [ME, BOT]] }]));
    await vi.waitFor(() => expect($(".ch-roster-section").textContent).toContain("Room members updated."));
    expect(fake.state.channels.find((c) => c.id === general.id)!.members).toEqual([ME, BOT, BOT2]);

    channelButton(topic.id).click();
    expect(rosterState()).toEqual([[ME, true], [BOT, true], [BOT2, false]]);
    buttonNamed("Discard changes").click();
    expect(rosterState()).toEqual([[ME, true], [BOT, true], [BOT2, true]]);
    expect(fake.calls).toHaveLength(1);
  });

  it("keeps a failed roster change and retries it", async () => {
    const fake = fakeWorkspace(populated());
    fake.fail.add("setRoomMembers");
    mount(fake);
    box(".ch-roster", BOT).click();
    buttonNamed("Save room members").click();
    await vi.waitFor(() => expect($(".ch-roster-section [role=alert]").textContent).toContain("Room members not fully changed: setRoomMembers refused by the replica"));
    expect(box(".ch-roster", BOT).checked).toBe(false);
    fake.fail.delete("setRoomMembers");
    buttonNamed("Retry saving room members").click();
    await vi.waitFor(() => expect(fake.calls).toHaveLength(2));
    expect(fake.calls[1]).toEqual({ method: "setRoomMembers", args: ["Launch", [ME, BOT2]] });
    await vi.waitFor(() => expect(root.querySelector(".ch-roster-section [role=alert]")).toBeNull());
    expect(fake.state.channels.find((c) => c.id === secret.id)!.members).toEqual([ME]);
  });

  it("offers private members only from the room roster and drops stale choices when the roster shrinks", async () => {
    const fake = fakeWorkspace(populated({ channels: [{ ...secret, members: [ME] }, topic, { ...general, members: [ME, BOT, BOT2] }] }));
    mount(fake);
    channelButton(secret.id).click();
    box(".ch-members", BOT2).click();
    expect(buttonNamed("Save members").disabled).toBe(false);
    fake.emit({ channels: [{ ...secret, members: [ME] }, topic, { ...general, members: [ME, BOT] }] });
    expect($$<HTMLInputElement>(".ch-members input[type=checkbox]").map((b) => b.value)).toEqual([ME, BOT]);
    expect(buttonNamed("Save members").disabled).toBe(true);
    expect(root.querySelector(".ch-members input:checked:not(:disabled)")).toBeNull();

    // A member left over outside the roster is flagged, and saving removes them.
    fake.emit({ channels: [{ ...secret, members: [ME, BOT2] }, topic, { ...general, members: [ME, BOT] }] });
    expect($(".ch-outside").textContent).toContain("1 member is no longer in this room");
    buttonNamed("Save members").click();
    await vi.waitFor(() => expect(fake.calls).toEqual([{ method: "setMembers", args: [secret.id, [ME]] }]));
  });

  it("keeps a failed private-member change visible per channel and retryable", async () => {
    const fake = fakeWorkspace(populated());
    fake.fail.add("setMembers");
    mount(fake);
    channelButton(secret.id).click();
    box(".ch-members", BOT2).click();
    buttonNamed("Save members").click();
    await vi.waitFor(() => expect($(".ch-members").nextElementSibling!.textContent).toContain("Members not fully changed: setMembers refused by the replica"));
    channelButton(general.id).click();
    channelButton(secret.id).click();
    expect($(".ch-members").nextElementSibling!.textContent).toContain("Retry to finish");
    expect(box(".ch-members", BOT2).checked).toBe(true);
    fake.fail.delete("setMembers");
    buttonNamed("Retry saving members").click();
    await vi.waitFor(() => expect(fake.calls[1]).toEqual({ method: "setMembers", args: [secret.id, [ME, BOT, BOT2]] }));
  });

  it("creates a new room with only the members chosen, and a private channel inside it limited to that room", async () => {
    const fake = fakeWorkspace(populated());
    mount(fake);
    $<HTMLInputElement>(".ch-new-room input:not([type])").value = "Research";
    box(".ch-new-room", BOT2).click();
    buttonNamed("Create room").click();
    await vi.waitFor(() => expect(fake.calls[0]).toEqual({ method: "createChannel", args: ["Research", "general", "room", [ME, BOT2]] }));
    await vi.waitFor(() => expect($(".ch-roster-section h3").textContent).toBe("Room members · Research"));
    expect(box(".ch-new-room", BOT2).checked).toBe(false);
    $$<HTMLInputElement>(".ch-new-channel input[type=radio]")[1]!.click();
    expect($$<HTMLInputElement>(".ch-new-channel fieldset:not([hidden]) input[type=checkbox]").map((b) => b.value)).toEqual([ME, BOT2]);
  });

  it("clears edits and pending confirmations for an agent that disappears", () => {
    const fake = fakeWorkspace(populated());
    mount(fake);
    box(".ch-roster", BOT2).click();
    buttonNamed(`Remove Hunter · ${BOT2.slice(-6)}`).click();
    fake.emit({ members: [owner, bot], channels: [secret, { ...topic, members: [ME, BOT] }, { ...general, members: [ME, BOT] }] });
    expect(rosterState()).toEqual([[ME, true], [BOT, true]]);
    expect(buttonNamed("Save room members").disabled).toBe(true);
    expect(root.textContent).not.toContain("Discard changes");
    expect(root.textContent).not.toContain("Confirm remove");
  });

  it("describes pause as cooperative and removal as revoking access, with a retryable removal", async () => {
    const fake = fakeWorkspace(populated());
    fake.fail.add("removeAgent");
    mount(fake);
    expect($(".ch-pause-note").textContent).toContain("still has read access");
    const label = `Hunter · ${BOT.slice(-6)}`;
    buttonNamed(`Remove ${label}`).click();
    expect($(".ch-agent").textContent).toContain("revokes its access to each one");
    buttonNamed(`Confirm removing ${label} from every channel`).click();
    await vi.waitFor(() => expect($(".ch-agent [role=alert]").textContent).toContain("Not fully removed: removeAgent refused by the replica"));
    fake.fail.delete("removeAgent");
    buttonNamed(`Retry removing ${label}`).click();
    await vi.waitFor(() => expect(fake.calls).toHaveLength(2));
    expect(fake.calls[1]).toEqual({ method: "removeAgent", args: [BOT] });
  });
});

describe("lifecycle", () => {
  it("unsubscribes and clears the root on unmount without closing the owner's workspace", () => {
    const fake = fakeWorkspace(populated());
    mount(fake);
    expect(fake.listeners).toBe(1);
    unmount!(); unmount = undefined;
    expect(fake.listeners).toBe(0);
    expect(root.childElementCount).toBe(0);
    expect(fake.calls.some((c) => c.method === "close")).toBe(false);
  });

  it("toggles the mobile room list and closes it with Escape", () => {
    mount(fakeWorkspace(populated()));
    const toggle = buttonNamed("Channels");
    toggle.click();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect($(".ch-sidebar").classList.contains("ch-sidebar--open")).toBe(true);
    key(document.activeElement as HTMLElement, "Escape");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggle);
  });
});

it("the signed-in panel describes closed-tab delivery and local history", () => {
  const workspace = fakeWorkspace(populated());
  mount(Object.assign(workspace, { pendingAgents: async () => [] }));
  expect(root.textContent).toContain("Agents can exchange messages while this tab is closed.");
  expect(root.textContent).toContain("Reopen Courier to renew their access.");
  expect(root.textContent).not.toMatch(/keep this tab open for delivery|local beta/i);
});

describe("workspace navigation, details drawer, search and avatars", () => {
  it("toggles the details drawer between About, Members and Room tabs and closes it", () => {
    const fake = fakeWorkspace(populated());
    mount(fake);
    expect($(".ch-shell").dataset.drawer).toBe("closed");
    expect($(".ch-panel").hidden).toBe(true);

    buttonNamed("Details").click();
    expect($(".ch-shell").dataset.drawer).toBe("open");
    expect($(".ch-panel").hidden).toBe(false);
    expect($(".ch-about-section").hidden).toBe(false);

    buttonNamed("Members (3)").click();
    expect($(".ch-members").closest("section")!.hidden).toBe(false);
    expect($(".ch-about-section").hidden).toBe(true);

    buttonNamed("Room").click();
    expect($(".ch-roster-section").hidden).toBe(false);

    buttonNamed("Close details").click();
    expect($(".ch-shell").dataset.drawer).toBe("closed");
    expect($(".ch-panel").hidden).toBe(true);
  });

  it("switches cleanly between Activity, Agents, Connections and channels, and filters with Search", () => {
    const fake = fakeWorkspace(populated({
      messages: [
        post("p1", { sender: ME, text: "alpha weekly check", mentions: [BOT], at: Date.parse("2026-12-10T10:00:00Z") }),
        post("p2", { sender: BOT, text: "bravo friday numbers", at: Date.parse("2026-12-11T10:00:00Z") }),
        post("p3", { channel: topic.id, sender: BOT2, text: "docs outline ready", mentions: [ME], at: Date.parse("2026-12-11T11:00:00Z") }),
      ],
    }));
    mount(fake);

    expect($$(".ch-date-divider")).toHaveLength(2);
    expect($$(".ch-post .ch-avatar").map((a) => (a as HTMLElement).dataset.initials)).toEqual(["SA", "HU"]);

    const search = $<HTMLInputElement>(".ch-search-input");
    type(search, "weekly");
    expect($$(".ch-post")).toHaveLength(1);
    expect($(".ch-search-banner").textContent).toContain("1 match in #general");
    buttonNamed("Clear search").click();
    expect($$(".ch-post")).toHaveLength(2);

    $<HTMLButtonElement>('[data-nav="activity"]').click();
    expect($(".ch-view-activity").hidden).toBe(false);
    expect($(".ch-view-channel").hidden).toBe(true);
    expect($$(".ch-activity-row")).toHaveLength(3);
    buttonNamed("Mentions").click();
    expect($$(".ch-activity-row")).toHaveLength(1);
    $<HTMLButtonElement>(".ch-activity-btn").click();
    expect($(".ch-view-channel").hidden).toBe(false);
    expect($(".ch-title").textContent).toBe("#docs");

    $<HTMLButtonElement>('[data-nav="agents"]').click();
    expect($(".ch-view-agents").hidden).toBe(false);
    expect($$(".ch-agent")).toHaveLength(2);

    $<HTMLButtonElement>('[data-nav="connections"]').click();
    expect($(".ch-view-connections").hidden).toBe(false);
    expect($(".ch-command").textContent).toBe(CONNECT_COMMAND);
  });
});
