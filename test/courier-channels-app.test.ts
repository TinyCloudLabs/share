import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "@tinycloud/courier-channels";

import {
  CHANNELS_FAILED_COPY, CHANNELS_NO_SPACE_COPY, CHANNELS_NO_SPACE_HINT, CHANNELS_OTHER_TAB_COPY, CHANNELS_SCOPE_COPY, CHANNELS_STANDALONE_COPY,
  SIGNED_OUT_CHANNELS, SIGN_OUT_CHANNELS_PAUSE_COPY, SIGN_OUT_CONFIRM_COPY, mountCourier, type CourierDeps,
} from "../src/courier/app.ts";
import type { EmbeddedCourier, EmbeddedEvents } from "../src/courier/embedded.ts";
import { ChannelsScopeError } from "../src/courier/scope.ts";
import type { CourierSession } from "../src/courier/session.ts";
import { StoreError, type CourierStore } from "../src/courier/store.ts";

const ADDRESS = "0x1234567890abcdef1234567890abcdef12345678";
const NOW = Date.parse("2026-10-20T12:00:00Z");
const VAULT_LOCKED = "Courier is already open for this account";

const emptyStore: CourierStore = {
  async list() { return { keys: [], truncated: false }; },
  async readJson() { return undefined; },
  async readOrders() { return undefined; },
  async createApproval() { return "created"; },
  async writeOrders() { return undefined; },
};

interface Log { events: string[] }

function fakeWorkspace(log: Log, name = "ws"): Workspace {
  return { close: () => { log.events.push(`close:${name}`); } } as unknown as Workspace;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const flush = async (): Promise<void> => { for (let turn = 0; turn < 20; turn += 1) await Promise.resolve(); };

/** Every request the page makes; a tab close must never reach the node's /session/retire. */
let requests: string[];
let root: HTMLElement;
beforeEach(() => {
  document.body.innerHTML = '<div id="root" aria-busy="true"></div>';
  root = document.querySelector<HTMLElement>("#root")!;
  HTMLDialogElement.prototype.showModal ??= function showModal(this: HTMLDialogElement) { this.setAttribute("open", ""); };
  requests = [];
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    requests.push(typeof input === "string" ? input : String((input as { url?: unknown } | null)?.url ?? input));
    return { ok: true, status: 204 } as unknown as Response;
  }));
  if (typeof navigator.sendBeacon === "function") vi.spyOn(navigator, "sendBeacon").mockImplementation((url) => { requests.push(String(url)); return true; });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function session(log: Log, overrides: Partial<Pick<CourierSession, "signOut">> = {}): CourierSession {
  const channels: CourierSession["channels"] = { get: async () => undefined, list: async () => undefined, put: async () => undefined };
  return {
    address: ADDRESS, store: emptyStore, channels,
    detach: () => { log.events.push("detach"); },
    dispose: async () => { log.events.push("dispose"); },
    signOut: overrides.signOut ?? (async () => { log.events.push("signOut"); return "openkey-ended"; }),
  };
}

/** A screen with a draft field, the way the real Channels screen keeps one. */
const mountWithDraft = (log: Log): CourierDeps["mountChannels"] => (host, workspace) => {
  log.events.push("mount");
  const draft = host.ownerDocument.createElement("textarea");
  draft.className = "test-draft";
  host.append(draft);
  void workspace;
  return () => { log.events.push("unmount"); draft.remove(); };
};

async function signIn(log: Log, deps: Partial<Pick<CourierDeps, "openChannels" | "mountChannels">> = {}, signed: CourierSession = session(log)): Promise<CourierSession> {
  mountCourier(root, {
    signIn: async () => signed,
    openChannels: deps.openChannels ?? (async (opened) => { log.events.push(`open:${opened.address}`); expect(opened.channels).toBe(signed.channels); return fakeWorkspace(log); }),
    mountChannels: deps.mountChannels ?? mountWithDraft(log),
    renderBody: () => undefined,
    now: () => NOW,
  });
  root.querySelector<HTMLButtonElement>(".auth-button")!.click();
  await vi.waitFor(() => expect(root.querySelector(".cr-tabs")).not.toBeNull());
  return signed;
}

const tabs = (): HTMLButtonElement[] => [...root.querySelectorAll<HTMLButtonElement>("[role=tab]")];
const tab = (name: string): HTMLButtonElement => tabs().find((button) => button.textContent?.startsWith(name))!;
const channelsPanel = (): HTMLElement => root.querySelector<HTMLElement>(".cr-channels")!;

const openSignOutDialog = (): HTMLElement => {
  root.querySelector<HTMLButtonElement>(".sender-signout")!.click();
  return root.querySelector<HTMLElement>(".sender-confirm-dialog")!;
};
const signOut = (): void => {
  openSignOutDialog();
  root.querySelector<HTMLButtonElement>(".sender-confirm-dialog .sender-confirm-revoke")!.click();
};

const pagehide = (): void => { window.dispatchEvent(new Event("pagehide")); };
const pageshow = (persisted: boolean): void => {
  const event = new Event("pageshow");
  Object.defineProperty(event, "persisted", { value: persisted });
  window.dispatchEvent(event);
};
const retired = (): string[] => requests.filter((url) => /session\/retire/.test(url));

describe("the signed-out page", () => {
  it("says channel messages flow over the owner's TinyCloud even with the tab closed, and what this browser keeps", () => {
    mountCourier(root, { signIn: () => Promise.reject(new Error("no")), openChannels: () => Promise.reject(new Error("no")), mountChannels: () => () => undefined, renderBody: () => undefined });
    const text = root.textContent ?? "";
    expect(text).toContain(SIGNED_OUT_CHANNELS);
    expect(SIGNED_OUT_CHANNELS).toMatch(/end-to-end encrypted/);
    expect(SIGNED_OUT_CHANNELS).toMatch(/directly over your TinyCloud/);
    expect(SIGNED_OUT_CHANNELS).toMatch(/even when this tab is closed/);
    expect(SIGNED_OUT_CHANNELS).toMatch(/rooms/);
    expect(SIGNED_OUT_CHANNELS).toMatch(/history encrypted on this device/);
    expect(text).toContain("xyz.tinycloud.channels/devices/");
  });

  it("no longer claims messages route through this browser or need it kept open", () => {
    mountCourier(root, { signIn: () => Promise.reject(new Error("no")), openChannels: () => Promise.reject(new Error("no")), mountChannels: () => () => undefined, renderBody: () => undefined });
    const text = root.textContent ?? "";
    for (const stale of [/routed through your own browser/i, /keep it open/i, /nothing is routed/i, /this browser routes/i]) {
      expect(text).not.toMatch(stale);
      expect(SIGNED_OUT_CHANNELS).not.toMatch(stale);
    }
  });
});

describe("the Channels tab", () => {
  it("is the first tab and the default, opened with the session's scoped kv and address, and mounted once", async () => {
    const log: Log = { events: [] };
    await signIn(log);
    expect(tabs().map((button) => button.textContent)).toEqual(["Channels", "Threads", "Needs you", "Orders"]);
    expect(tab("Channels").getAttribute("aria-selected")).toBe("true");
    await vi.waitFor(() => expect(log.events).toEqual([`open:${ADDRESS}`, "mount"]));
    expect(channelsPanel().hidden).toBe(false);
    expect(root.querySelector<HTMLElement>(".cr-panel")!.hidden).toBe(true);
  });

  it("keeps the mounted screen and its draft across tab changes, without mounting again", async () => {
    const log: Log = { events: [] };
    await signIn(log);
    const draft = await vi.waitFor(() => { const field = root.querySelector<HTMLTextAreaElement>(".test-draft"); expect(field).not.toBeNull(); return field!; });
    draft.value = "half a thought";
    tab("Threads").click();
    expect(channelsPanel().hidden).toBe(true);
    tab("Needs you").click();
    tab("Orders").click();
    tab("Channels").click();
    expect(channelsPanel().hidden).toBe(false);
    expect(root.querySelector(".test-draft")).toBe(draft);
    expect(draft.value).toBe("half a thought");
    expect(log.events.filter((event) => event === "mount")).toHaveLength(1);
  });

  it("opens the workspace on sign-in even when another tab is chosen first", async () => {
    const log: Log = { events: [] };
    const opening = deferred<Workspace>();
    await signIn(log, { openChannels: () => opening.promise });
    tab("Threads").click();
    opening.resolve(fakeWorkspace(log));
    await vi.waitFor(() => expect(log.events).toEqual(["mount"]));
    expect(channelsPanel().hidden).toBe(true);
  });

  it("closes the workspace when the screen fails to mount, and says so with a retry", async () => {
    const log: Log = { events: [] };
    let attempts = 0;
    await signIn(log, {
      mountChannels: (host, workspace) => {
        attempts += 1;
        if (attempts === 1) throw new Error("boom");
        return mountWithDraft(log)(host, workspace);
      },
    });
    await vi.waitFor(() => expect(channelsPanel().querySelector(".tc-status--danger")?.textContent).toBe(CHANNELS_FAILED_COPY));
    expect(log.events).toEqual([`open:${ADDRESS}`, "close:ws"]);
    channelsPanel().querySelector<HTMLButtonElement>(".cr-channels-retry")!.click();
    await vi.waitFor(() => expect(log.events).toContain("mount"));
    expect(channelsPanel().querySelector(".tc-status--danger")).toBeNull();
  });

  it("explains a missing agents space, and how to create it", async () => {
    const log: Log = { events: [] };
    await signIn(log, { openChannels: () => Promise.reject(new StoreError("no-space")) });
    await vi.waitFor(() => expect(channelsPanel().querySelector(".tc-status--danger")?.textContent).toBe(CHANNELS_NO_SPACE_COPY));
    expect(channelsPanel().textContent).toContain(CHANNELS_NO_SPACE_HINT);
  });

  it("treats the node's 'space not found' the same way", async () => {
    const log: Log = { events: [] };
    await signIn(log, { openChannels: () => Promise.reject(new Error("Space not found")) });
    await vi.waitFor(() => expect(channelsPanel().querySelector(".tc-status--danger")?.textContent).toBe(CHANNELS_NO_SPACE_COPY));
  });

  it("stops and says so when the client reaches outside its kv scope", async () => {
    const log: Log = { events: [] };
    await signIn(log, { openChannels: () => Promise.reject(new ChannelsScopeError()) });
    await vi.waitFor(() => expect(channelsPanel().querySelector(".tc-status--danger")?.textContent).toBe(CHANNELS_SCOPE_COPY));
  });

  it("keeps the other tabs working while Channels failed", async () => {
    const log: Log = { events: [] };
    await signIn(log, { openChannels: () => Promise.reject(new Error("offline")) });
    await vi.waitFor(() => expect(channelsPanel().querySelector(".tc-status--danger")).not.toBeNull());
    tab("Threads").click();
    await vi.waitFor(() => expect(root.querySelector("[aria-busy=true].cr-panel")).toBeNull());
    expect(root.querySelector<HTMLElement>(".cr-panel")!.hidden).toBe(false);
  });

  it("a standalone session without owner access gets a calm note, not a red alert", async () => {
    const log: Log = { events: [] };
    const standalone = Object.assign(new Error("standalone"), { name: "ChannelsStandaloneRequired" });
    await signIn(log, { openChannels: () => Promise.reject(standalone) });
    await vi.waitFor(() => expect(channelsPanel().querySelector(".tc-status--info")?.textContent).toBe(CHANNELS_STANDALONE_COPY));
    expect(channelsPanel().querySelector(".tc-status--danger")).toBeNull();
    expect(channelsPanel().querySelector("[role=alert]")).toBeNull();
    // Outside One there is no "Open Courier": this is the Courier page.
    expect(channelsPanel().querySelector(".cr-channels-open")).toBeNull();
    expect(channelsPanel().querySelector(".cr-channels-retry")?.textContent).toBe("Try again");
  });
});

describe("Channels open in another tab (S4)", () => {
  it("says calmly that Channels is open elsewhere instead of the generic failure", async () => {
    const log: Log = { events: [] };
    await signIn(log, { openChannels: () => Promise.reject(new Error(VAULT_LOCKED)) });
    await vi.waitFor(() => expect(channelsPanel().querySelector(".tc-status--info")?.textContent).toBe(CHANNELS_OTHER_TAB_COPY));
    expect(CHANNELS_OTHER_TAB_COPY).toMatch(/another tab/);
    expect(channelsPanel().querySelector(".tc-status--danger")).toBeNull();
    expect(channelsPanel().querySelector("[role=alert]")).toBeNull();
    expect(channelsPanel().textContent).not.toContain(CHANNELS_FAILED_COPY);
  });

  it("recognises the lock error when it is wrapped as a cause", async () => {
    const log: Log = { events: [] };
    const wrapped = new Error("vault open failed", { cause: new Error(VAULT_LOCKED) });
    await signIn(log, { openChannels: () => Promise.reject(wrapped) });
    await vi.waitFor(() => expect(channelsPanel().querySelector(".tc-status--info")?.textContent).toBe(CHANNELS_OTHER_TAB_COPY));
  });

  it("opens here once the other tab lets go and the user tries again", async () => {
    const log: Log = { events: [] };
    let attempts = 0;
    await signIn(log, {
      openChannels: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error(VAULT_LOCKED);
        return fakeWorkspace(log);
      },
    });
    await vi.waitFor(() => expect(channelsPanel().querySelector(".tc-status--info")).not.toBeNull());
    channelsPanel().querySelector<HTMLButtonElement>(".cr-channels-retry")!.click();
    await vi.waitFor(() => expect(log.events).toEqual(["mount"]));
    expect(channelsPanel().querySelector(".tc-status")).toBeNull();
  });

  it("a closing tab releases its workspace (and so the vault lock) on pagehide", async () => {
    const log: Log = { events: [] };
    await signIn(log);
    await vi.waitFor(() => expect(log.events).toContain("mount"));
    pagehide();
    expect(log.events).toContain("close:ws");
  });
});

describe("pagehide: local cleanup only (M1)", () => {
  it("unmounts, closes the workspace, then detaches: never signs out, never disposes, never retires the session", async () => {
    const log: Log = { events: [] };
    await signIn(log);
    await vi.waitFor(() => expect(log.events).toContain("mount"));
    pagehide();
    await flush();
    expect(log.events).toEqual([`open:${ADDRESS}`, "mount", "unmount", "close:ws", "detach"]);
    expect(log.events).not.toContain("signOut");
    expect(log.events).not.toContain("dispose");
    expect(retired()).toEqual([]);
  });

  it("detaches only once when pagehide fires again", async () => {
    const log: Log = { events: [] };
    await signIn(log);
    await vi.waitFor(() => expect(log.events).toContain("mount"));
    pagehide();
    pagehide();
    await flush();
    expect(log.events.filter((event) => event === "detach")).toHaveLength(1);
  });

  it("closes a workspace still opening at pagehide on arrival, without mounting it or signing out", async () => {
    const log: Log = { events: [] };
    const opening = deferred<Workspace>();
    await signIn(log, { openChannels: () => opening.promise });
    pagehide();
    opening.resolve(fakeWorkspace(log, "late"));
    await vi.waitFor(() => expect(log.events).toContain("close:late"));
    expect(log.events).toEqual(["detach", "close:late"]);
  });

  it("a sign-in that completes after pagehide is detached, never shown and never signed out", async () => {
    const log: Log = { events: [] };
    const pending = deferred<CourierSession>();
    const openChannels = vi.fn(async () => fakeWorkspace(log));
    mountCourier(root, { signIn: () => pending.promise, openChannels, mountChannels: mountWithDraft(log), renderBody: () => undefined, now: () => NOW });
    root.querySelector<HTMLButtonElement>(".auth-button")!.click();
    pagehide();
    pending.resolve(session(log));
    await flush();
    expect(log.events).toEqual(["detach"]);
    expect(openChannels).not.toHaveBeenCalled();
    expect(root.querySelector(".cr-tabs")).toBeNull();
    expect(retired()).toEqual([]);
  });

  it("an explicit sign-out in flight at pagehide is left to finish: no detach on top of it, no render after", async () => {
    const log: Log = { events: [] };
    const ending = deferred<"openkey-ended">();
    await signIn(log, {}, session(log, { signOut: () => { log.events.push("signOut"); return ending.promise; } }));
    await vi.waitFor(() => expect(log.events).toContain("mount"));
    signOut();
    pagehide();
    ending.resolve("openkey-ended");
    await flush();
    expect(log.events.filter((event) => event === "signOut")).toHaveLength(1);
    expect(log.events).not.toContain("detach");
    expect(log.events).not.toContain("dispose");
    expect(root.querySelector(".auth-button")).toBeNull();
  });

  it("restored from the back/forward cache, the page starts signed out instead of using a detached session", async () => {
    const log: Log = { events: [] };
    await signIn(log);
    await vi.waitFor(() => expect(log.events).toContain("mount"));
    pagehide();
    pageshow(true);
    expect(root.querySelector(".auth-button")).not.toBeNull();
    expect(root.querySelector(".cr-tabs")).toBeNull();
    expect(log.events).not.toContain("signOut");
  });

  it("an ordinary pageshow (not restored) changes nothing", async () => {
    const log: Log = { events: [] };
    await signIn(log);
    await vi.waitFor(() => expect(log.events).toContain("mount"));
    pageshow(false);
    expect(root.querySelector(".cr-tabs")).not.toBeNull();
    expect(log.events).not.toContain("detach");
  });
});

describe("explicit Sign out (M1)", () => {
  it("distinguishes signing out from pausing, removing an agent and closing the tab", async () => {
    const log: Log = { events: [] };
    await signIn(log);
    const dialog = openSignOutDialog();
    const text = dialog.textContent ?? "";
    expect(text).toContain(SIGN_OUT_CONFIRM_COPY);
    expect(text).toContain(SIGN_OUT_CHANNELS_PAUSE_COPY);
    expect(text).toContain("on this device and stops automatic renewal until you sign in again");
    expect(text).toContain("Agents can still exchange messages until their current access expires, up to 7 days");
    expect(text).toContain("Pause an agent first to stop it posting");
    expect(text).toContain("remove it to end its access immediately");
    expect(text).toContain("Closing the tab keeps you signed in");
    expect(log.events).not.toContain("signOut");
  });

  it("unmounts and closes the workspace before calling signOut(), and does not detach or dispose", async () => {
    const log: Log = { events: [] };
    await signIn(log);
    await vi.waitFor(() => expect(log.events).toContain("mount"));
    signOut();
    await vi.waitFor(() => expect(root.querySelector(".auth-button")).not.toBeNull());
    expect(log.events).toEqual([`open:${ADDRESS}`, "mount", "unmount", "close:ws", "signOut"]);
  });

  it("closes a workspace that finishes opening after sign-out and never mounts it", async () => {
    const log: Log = { events: [] };
    const opening = deferred<Workspace>();
    await signIn(log, { openChannels: () => opening.promise });
    signOut();
    await vi.waitFor(() => expect(root.querySelector(".auth-button")).not.toBeNull());
    opening.resolve(fakeWorkspace(log, "late"));
    await vi.waitFor(() => expect(log.events).toContain("close:late"));
    expect(log.events).not.toContain("mount");
    expect(root.querySelector(".cr-channels")).toBeNull();
  });

  it("a pagehide after sign-out finished does nothing more", async () => {
    const log: Log = { events: [] };
    await signIn(log);
    signOut();
    await vi.waitFor(() => expect(root.querySelector(".auth-button")).not.toBeNull());
    pagehide();
    await flush();
    expect(log.events.filter((event) => event === "signOut")).toHaveLength(1);
    expect(log.events).not.toContain("detach");
  });

  it("if signOut() fails, the tab still lets go locally and says the sign-out wasn't confirmed", async () => {
    const log: Log = { events: [] };
    await signIn(log, {}, session(log, { signOut: async () => { log.events.push("signOut"); throw new Error("offline"); } }));
    signOut();
    await vi.waitFor(() => expect(root.querySelector(".auth-button")).not.toBeNull());
    expect(log.events.slice(-2)).toEqual(["signOut", "detach"]);
    expect(root.querySelector(".auth-status")?.textContent).toMatch(/didn't confirm the sign-out/);
  });
});

function fakeEmbedded() {
  let events: EmbeddedEvents | undefined;
  const calls = { opened: 0, stopped: 0, refused: 0 };
  const embedded: EmbeddedCourier = {
    start: (given) => { events = given; },
    accessRefused: () => { calls.refused += 1; },
    openStandalone: () => { calls.opened += 1; },
    stop: () => { calls.stopped += 1; },
  };
  return { embedded, calls, events: () => events! };
}

async function mountEmbedded(log: Log) {
  const run = fakeEmbedded();
  const openChannels = vi.fn(async () => fakeWorkspace(log));
  const mountChannels = vi.fn(mountWithDraft(log));
  mountCourier(root, { embedded: run.embedded, embeddedWaitMs: 5_000, signIn: () => Promise.reject(new Error("OpenKey must not open inside the frame")), openChannels, mountChannels, renderBody: () => undefined, now: () => NOW });
  const granted = session(log);
  run.events().onSession(granted);
  await vi.waitFor(() => expect(root.querySelector(".cr-tabs")).not.toBeNull());
  await vi.waitFor(() => expect(root.querySelector("[aria-busy=true].cr-panel")).toBeNull());
  return { ...run, openChannels, mountChannels, granted };
}

describe("inside One's frame (M3)", () => {
  it("lands on Threads, with no red Channels banner anywhere and nothing opened", async () => {
    const log: Log = { events: [] };
    const run = await mountEmbedded(log);
    expect(tab("Threads").getAttribute("aria-selected")).toBe("true");
    expect(tab("Channels").getAttribute("aria-selected")).toBe("false");
    expect(channelsPanel().hidden).toBe(true);
    expect(root.querySelector<HTMLElement>(".cr-panel")!.hidden).toBe(false);
    expect(root.querySelector(".tc-status--danger")).toBeNull();
    expect(root.querySelector("[role=alert]")).toBeNull();
    expect(run.openChannels).not.toHaveBeenCalled();
    expect(run.mountChannels).not.toHaveBeenCalled();
  });

  it("the Channels tab shows a calm Open Courier prompt that opens the standalone page", async () => {
    const log: Log = { events: [] };
    const run = await mountEmbedded(log);
    tab("Channels").click();
    expect(channelsPanel().hidden).toBe(false);
    const note = channelsPanel().querySelector(".tc-status--info");
    expect(note?.textContent).toBe(CHANNELS_STANDALONE_COPY);
    expect(note?.getAttribute("role")).toBeNull();
    expect(channelsPanel().querySelector(".tc-status--danger")).toBeNull();
    const open = channelsPanel().querySelector<HTMLButtonElement>(".cr-channels-open")!;
    expect(open.textContent).toBe("Open Courier");
    expect(channelsPanel().querySelector(".cr-channels-retry")).toBeNull();
    open.click();
    expect(run.calls.opened).toBe(1);
    expect(run.openChannels).not.toHaveBeenCalled();
  });

  it("stays calm across tab navigation, by click and by keyboard", async () => {
    const log: Log = { events: [] };
    const run = await mountEmbedded(log);
    for (const name of ["Channels", "Needs you", "Channels", "Orders", "Threads", "Channels"]) {
      tab(name).click();
      expect(tab(name).getAttribute("aria-selected")).toBe("true");
      expect(root.querySelector(".tc-status--danger")).toBeNull();
    }
    tab("Threads").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    expect(tab("Channels").getAttribute("aria-selected")).toBe("true");
    expect(channelsPanel().querySelector(".tc-status--info")?.textContent).toBe(CHANNELS_STANDALONE_COPY);
    expect(root.querySelector(".tc-status--danger")).toBeNull();
    expect(run.openChannels).not.toHaveBeenCalled();
  });

  it("a regrant reloads the mailbox without opening Channels or turning the prompt red", async () => {
    const log: Log = { events: [] };
    const run = await mountEmbedded(log);
    run.events().onRegranted();
    await flush();
    tab("Channels").click();
    expect(channelsPanel().querySelector(".tc-status--info")?.textContent).toBe(CHANNELS_STANDALONE_COPY);
    expect(run.openChannels).not.toHaveBeenCalled();
  });

  it("pagehide detaches the frame's session and stops the embed, never signing out", async () => {
    const log: Log = { events: [] };
    const run = await mountEmbedded(log);
    pagehide();
    await flush();
    expect(log.events).toEqual(["detach"]);
    expect(run.calls.stopped).toBe(1);
    expect(retired()).toEqual([]);
  });

  it("a grant that arrives after pagehide is detached and never shown", async () => {
    const log: Log = { events: [] };
    const run = fakeEmbedded();
    mountCourier(root, { embedded: run.embedded, embeddedWaitMs: 5_000, signIn: () => Promise.reject(new Error("no")), openChannels: async () => fakeWorkspace(log), mountChannels: mountWithDraft(log), renderBody: () => undefined, now: () => NOW });
    pagehide();
    run.events().onSession(session(log));
    await flush();
    expect(log.events).toEqual(["detach"]);
    expect(root.querySelector(".cr-tabs")).toBeNull();
  });
});

it("restores a saved account once on standalone boot and stays signed out after confirmation", async () => {
  const log: Log = { events: [] };
  const resume = vi.fn(async () => session(log));
  const signIn = vi.fn(async () => session(log));
  mountCourier(root, { resume, signIn, openChannels: async () => fakeWorkspace(log), mountChannels: mountWithDraft(log), renderBody: () => undefined });
  await vi.waitFor(() => expect(tab("Channels").getAttribute("aria-selected")).toBe("true"));
  expect(log.events).toContain("mount");
  signOut();
  await vi.waitFor(() => expect(root.querySelector(".auth-button")).not.toBeNull());
  expect(resume).toHaveBeenCalledOnce();
  expect(signIn).not.toHaveBeenCalled();
  expect(log.events).toContain("signOut");
});
