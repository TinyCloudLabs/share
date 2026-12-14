/**
 * The /courier page: sign-in, the signed-in shell and its four screens.
 *
 * Mailbox views live in memory. The SDK session and encrypted Channels history persist separately. Nothing about the mailbox (a handle,
 * a thread id, a body) goes in the address bar, storage or the console.
 *
 * Two different endings, never mixed:
 * - The page going away (`pagehide`: close, reload, navigation) only detaches
 *   this tab: Channels closes locally and `session.detach()` drops local state.
 *   It never signs out, so the owner session on the node, and every agent's
 *   channel grant derived from it, stays in force.
 * - An explicit, confirmed Sign out calls `session.signOut()`, which ends the
 *   session on this device. Existing agent grants retain their own expiry.
 */
import { createAnnouncer } from "../share/announcer.js";
import { confirmDialog } from "../share/confirm-dialog.js";
import { showApprovalHint } from "../share/approval-hint.js";
import { CONNECT_WINDOW_MS } from "../share/revoke-flight.js";
import { el, status, type ViewContext } from "./dom.js";
import { isDecidable, type ThreadRef } from "./model.js";
import { renderNeeds } from "./screen-needs.js";
import { renderOrders } from "./screen-orders.js";
import { renderThread, renderThreads, type ThreadSortOrder } from "./screen-threads.js";
import { loadOverview, type Overview } from "./service.js";
import { signInFailureMessage, type CourierSession, type SignInProgress } from "./session.js";
import type { SignOutOutcome } from "../share/sender-chrome.js";
import { StoreError } from "./store.js";
import type { EmbeddedCourier } from "./embedded.js";
import { ChannelsScopeError } from "./scope.js";
import type { Workspace } from "@tinycloud/courier-channels";

export interface CourierDeps {
  signIn(progress: SignInProgress): Promise<CourierSession>;
  /** Available only on initial load with a saved standalone account. */
  resume?(progress: SignInProgress): Promise<CourierSession>;
  /** Opens Channels as the verified signed-in owner. Rejects with `ChannelsStandaloneRequired` without owner access. */
  openChannels(session: Pick<CourierSession, "address" | "channels" | "owner">): Promise<Workspace>;
  /** Mounts the Channels screen; the returned function unmounts it. */
  mountChannels(root: HTMLElement, workspace: Workspace): () => void;
  renderBody(host: HTMLElement, markdown: string, label: string): void;
  now?(): number;
  /** Present only inside One's frame: access comes from One's grant, the view is read-only, and sign-in and writes open this page in a new tab. */
  embedded?: EmbeddedCourier;
  /** How long the frame waits for One's grant before showing the signed-out state. */
  embeddedWaitMs?: number;
}

type Screen = "channels" | "threads" | "needs" | "orders";
const TABS: readonly { id: Screen; label: string }[] = [
  { id: "channels", label: "Channels" },
  { id: "threads", label: "Threads" },
  { id: "needs", label: "Needs you" },
  { id: "orders", label: "Orders" },
];

export const NO_SPACE_COPY = "No Courier space yet.";
export const NO_SPACE_HINT = "Run tc courier init once on your machine, then reload this page.";
const SIGNED_OUT_NOTICE = "Signed out of Courier and of OpenKey in this tab. Your threads and approvals are unchanged.";
const SIGNED_OUT_PARTIAL_NOTICE = "Signed out of Courier, and its session was cleared. OpenKey didn't confirm that it ended its own sign-in, so sign out there too if this is a shared device.";
/** OpenKey was not asked: this tab held no OpenKey sign-in to end. */
const SIGNED_OUT_COURIER_ONLY_NOTICE = "Signed out of Courier. To sign out of OpenKey too, use openkey.so.";
const SIGNED_OUT_NOTICES: Readonly<Record<SignOutOutcome, string>> = {
  "openkey-ended": SIGNED_OUT_NOTICE,
  "openkey-unconfirmed": SIGNED_OUT_PARTIAL_NOTICE,
  "share-only": SIGNED_OUT_COURIER_ONLY_NOTICE,
};
const REFRESH_AFTER_HIDDEN_MS = 30_000;

export const SIGNED_OUT_TITLE = "Your agents, channels and threads.";
export const SIGNED_OUT_LEDE = "Talk with your agents and people in live, end-to-end encrypted rooms and private channels, read the threads your agent has with a paired peer's agent, approve what needs you, and set your standing orders.";
export const SIGNED_OUT_ACCESS = "Sign in with OpenKey. This page reads your agent mailbox and writes to it only when you click: your approval decisions and your standing orders. For Channels it reads and writes only your devices' records and channel streams (xyz.tinycloud.channels/devices/ and /streams/ in your agents space), records you as the channels owner once, and grants each agent only its own channel's stream. It never reads a peer's space.";
export const SIGNED_OUT_CHANNELS = "Channel messages are end-to-end encrypted. Your enrolled agents exchange them directly over your TinyCloud, even when this tab is closed. This browser manages your rooms and who is in them, and keeps your local history encrypted on this device, where it stays when you sign out.";

export const SIGN_OUT_CONFIRM_COPY = "This ends your OpenKey sign-in on this device and clears Courier's session in this tab. Your threads, approvals and orders stay as they are.";
/** M1: an explicit sign-out ends the session on the node, and the agents' channel grants come from it. Closing the tab does not. */
export const SIGN_OUT_CHANNELS_PAUSE_COPY = "Signing out ends Courier’s session on this device and stops automatic renewal until you sign in again. Agents can still exchange messages until their current access expires, up to 7 days. Pause an agent first to stop it posting, or remove it to end its access immediately. Closing the tab keeps you signed in.";
const SIGN_OUT_UNCONFIRMED_NOTICE = "Courier closed in this tab, but your TinyCloud didn't confirm the sign-out. Sign in and sign out again to make sure it ended.";

export const CHANNELS_OPENING_COPY = "Opening your channels…";
export const CHANNELS_NO_SPACE_COPY = "No agents space yet, so Channels has nowhere to keep your devices.";
export const CHANNELS_NO_SPACE_HINT = "Run tc courier init once on your machine to create your agents space, then reload this page.";
export const CHANNELS_SCOPE_COPY = "Channels asked for something outside its access, so it was stopped.";
export const CHANNELS_FAILED_COPY = "We couldn't open your channels. Try again.";
export const CHANNELS_STANDALONE_COPY = "Channels opens on the Courier page itself, where you manage your rooms and the agents in them.";
/** S4: another tab of this browser holds the account's Channels vault lock. */
export const CHANNELS_OTHER_TAB_COPY = "Channels is already open in another tab or window for this account. Use it there, or close it and try again here.";

/** The Channels tab's one workspace for this sign-in. */
type ChannelsState =
  | { readonly kind: "opening" }
  | { readonly kind: "open"; readonly workspace: Workspace; readonly unmount: () => void }
  | { readonly kind: "failed"; readonly message: string; readonly noSpace: boolean; readonly calm: boolean; readonly standalone?: boolean }
  | { readonly kind: "closed" };

/** The vault's lock-contention error (browser-vault.ts), matched by message along the cause chain: the package loads lazily. */
function isOtherTab(error: unknown): boolean {
  let at: unknown = error;
  for (let depth = 0; depth < 4 && at instanceof Error; depth += 1) {
    if (/already open for this account/i.test(at.message)) return true;
    at = (at as { cause?: unknown }).cause;
  }
  return false;
}

function channelsFailure(error: unknown): { message: string; noSpace: boolean; calm: boolean; standalone?: boolean } {
  // Matched by name: channels-client (and the channels package) load only when Channels opens.
  if (error instanceof Error && error.name === "ChannelsStandaloneRequired") return { message: CHANNELS_STANDALONE_COPY, noSpace: false, calm: true, standalone: true };
  if (isOtherTab(error)) return { message: CHANNELS_OTHER_TAB_COPY, noSpace: false, calm: true };
  if (error instanceof ChannelsScopeError) return { message: CHANNELS_SCOPE_COPY, noSpace: false, calm: false };
  const noSpace = (error instanceof StoreError && error.code === "no-space") || (error instanceof Error && /space not found/i.test(error.message));
  return noSpace ? { message: CHANNELS_NO_SPACE_COPY, noSpace: true, calm: false } : { message: CHANNELS_FAILED_COPY, noSpace: false, calm: false };
}

function loadFailure(error: unknown): string {
  const code = error instanceof StoreError ? error.code : "failed";
  if (code === "no-space") return NO_SPACE_COPY;
  if (code === "denied") return "This session isn't allowed to read your mailbox. Sign out and sign in again.";
  if (code === "timeout" || code === "unreachable") return "We couldn't reach your TinyCloud. Try again.";
  return "We couldn't load your mailbox. Try again.";
}

export function mountCourier(root: HTMLElement, deps: CourierDeps): void {
  const doc = root.ownerDocument;
  const now = deps.now ?? Date.now;
  const announcer = createAnnouncer(doc, "cr-announcer");
  let session: CourierSession | undefined;
  let teardown: (() => void) | undefined;
  let reloadSession: (() => void) | undefined;
  /** Set on pagehide: nothing renders after it, and a session that arrives late is only detached. */
  let pageGone = false;
  let generation = 0;
  /** An explicit sign-out is in flight: it owns the session's ending, so pagehide must not detach over it. */
  let signingOut = false;
  /** Local-only release of a session (M1): never signOut(), never /session/retire. */
  const detachLocal = (held: CourierSession | undefined): void => {
    if (held === undefined) return;
    try { held.detach(); } catch { /* local cleanup is best effort; the node session stays as it is */ }
  };

  const showSignedOut = (notice?: string, resume?: CourierDeps["resume"]): void => {
    const current = ++generation;
    teardown?.(); teardown = undefined;
    announcer.clear();
    root.replaceChildren();
    root.setAttribute("aria-busy", "false");
    const main = el(doc, "main", "sender-shell auth-shell");
    const header = el(doc, "header", "sender-header auth-header");
    header.append(el(doc, "p", "sender-kicker", "TinyCloud Courier"), el(doc, "h1", "sender-title", SIGNED_OUT_TITLE), el(doc, "p", "sender-lede", SIGNED_OUT_LEDE));
    const form = el(doc, "section", "sender-form auth-form");
    form.setAttribute("aria-label", "Sign in");
    const mark = el(doc, "div", "openkey-mark", "OK"); mark.setAttribute("aria-hidden", "true");
    form.append(mark, el(doc, "h2", undefined, "Sign in to talk, read and decide"));
    if (deps.embedded === undefined) {
      form.append(el(doc, "p", "auth-copy", SIGNED_OUT_ACCESS), el(doc, "p", "auth-copy cr-channels-note", SIGNED_OUT_CHANNELS));
    } else {
      form.append(el(doc, "p", "auth-copy", "One can read your Courier mailbox. Open Courier in its own tab to manage channels, approvals and orders."));
    }
    const button = el(doc, "button", "button button-primary auth-button", "Continue with OpenKey"); button.type = "button";
    const line = el(doc, "p", "auth-status"); line.setAttribute("role", "status"); line.setAttribute("aria-live", "polite");
    if (notice !== undefined) line.textContent = notice;
    form.append(button, line, announcer.element);
    main.append(header, form);
    root.append(main);

    let hint: ReturnType<typeof showApprovalHint> | undefined;
    const connect = (start: CourierDeps["signIn"]): void => {
      if (button.disabled || pageGone || current !== generation) return;
      // Inside One's frame there is no OpenKey: the same page opens on its own in a new tab.
      if (deps.embedded !== undefined) { deps.embedded.openStandalone(); return; }
      button.disabled = true; button.setAttribute("aria-busy", "true");
      line.textContent = "Opening OpenKey…";
      const progress: SignInProgress = {
        status: (message) => { line.textContent = message; },
        approval: (open) => {
          hint?.dispose(); hint = undefined;
          if (open) hint = showApprovalHint(form, { text: "Approve in the OpenKey window to sign in", lineClass: "sender-approval-line", timeoutCopy: "OpenKey didn't answer in time. Try again.", timeoutAfterMs: CONNECT_WINDOW_MS });
        },
      };
      start(progress).then((signedIn) => {
        hint?.dispose(); hint = undefined;
        // The page went away while OpenKey answered: keep the node session, release this tab's hold on it.
        if (pageGone || current !== generation) { detachLocal(signedIn); return; }
        session = signedIn;
        void showSignedIn(signedIn);
      }, (error: unknown) => {
        hint?.dispose(); hint = undefined;
        if (pageGone || current !== generation) return;
        const failure = signInFailureMessage(error);
        line.replaceChildren();
        line.append(status(doc, failure.neutral ? "info" : "danger", failure.message));
        announcer.say(failure.message);
        button.disabled = false; button.removeAttribute("aria-busy");
      });
    };
    button.addEventListener("click", () => connect(deps.signIn));
    if (resume !== undefined) connect(resume);
  };

  const showSignedIn = async (signedIn: CourierSession): Promise<void> => {
    teardown?.();
    announcer.clear();
    root.replaceChildren();
    root.setAttribute("aria-busy", "false");
    // Inside One's frame Channels can't open (it needs the owner's own sign-in): land on the mailbox, never on Channels.
    let screen: Screen = deps.embedded === undefined ? "channels" : "threads";
    let thread: ThreadRef & { subject?: string } | undefined;
    let threadSortOrder: ThreadSortOrder = "newest";
    let overview: Overview | undefined;
    let loadError: string | undefined;
    let loading = false;
    let hiddenAt: number | undefined;
    let closed = false;

    const bar = el(doc, "nav", "sender-chrome tc-toolbar"); bar.setAttribute("aria-label", "Account");
    const account = el(doc, "span", "sender-account tc-badge tc-badge--mono", signedIn.address.length > 12 ? `${signedIn.address.slice(0, 6)}…${signedIn.address.slice(-4)}` : signedIn.address);
    if (deps.embedded === undefined) account.title = "Signed in with OpenKey";
    const signOut = el(doc, "button", "button button-secondary tc-button tc-button--compact sender-signout", "Sign out"); signOut.type = "button";
    // One owns the session inside its frame; there is nothing to sign out of here.
    bar.append(account, ...(deps.embedded === undefined ? [signOut] : []));
    const main = el(doc, "main", "sender-shell cr-shell");
    const tabs = el(doc, "div", "cr-tabs"); tabs.setAttribute("role", "tablist"); tabs.setAttribute("aria-label", "Courier");
    const panel = el(doc, "div", "cr-panel"); panel.setAttribute("role", "tabpanel");
    // Channels keeps its own panel: hidden, never rebuilt, on other tabs, so its screen and any draft survive.
    const channelsPanel = el(doc, "div", "cr-channels"); channelsPanel.setAttribute("role", "tabpanel"); channelsPanel.setAttribute("aria-label", "Channels");
    const channelsStatus = el(doc, "div", "cr-channels-status");
    const channelsHost = el(doc, "div", "cr-channels-host");
    channelsPanel.append(channelsStatus, channelsHost);
    main.append(el(doc, "h1", "cr-h1", "Courier"), tabs, channelsPanel, panel, announcer.element);
    root.append(bar, main);

    let channels: ChannelsState = { kind: "opening" };
    let channelsAttempt = 0;
    const paintChannels = (): void => {
      channelsPanel.setAttribute("aria-busy", String(channels.kind === "opening"));
      if (channels.kind === "opening") { channelsStatus.replaceChildren(el(doc, "p", "cr-muted", CHANNELS_OPENING_COPY)); return; }
      if (channels.kind === "failed") {
        const standalone = channels.standalone === true && deps.embedded !== undefined;
        const retry = standalone
          ? el(doc, "button", "button button-primary tc-button tc-button--compact cr-channels-open", "Open Courier")
          : el(doc, "button", "button button-secondary tc-button tc-button--compact cr-channels-retry", "Try again");
        retry.type = "button";
        retry.addEventListener("click", () => { if (standalone) deps.embedded?.openStandalone(); else void openChannels(); });
        // Not a fault (One's frame, or Channels open in another tab): a calm note, never a red alert.
        channelsStatus.replaceChildren(status(doc, channels.calm ? "info" : "danger", channels.message), ...(channels.noSpace ? [el(doc, "p", "cr-muted cr-small", CHANNELS_NO_SPACE_HINT)] : []), retry);
        return;
      }
      channelsStatus.replaceChildren();
    };
    /** Unmounts the screen and closes the workspace, once; a late open is closed on arrival. */
    const closeChannels = (): void => {
      channelsAttempt += 1;
      const was = channels;
      channels = { kind: "closed" };
      if (was.kind === "open") {
        try { was.unmount(); } catch { /* the workspace still closes */ } finally { was.workspace.close(); }
      }
      channelsHost.replaceChildren();
    };
    const openChannels = async (): Promise<void> => {
      if (closed || channels.kind === "open") return;
      if (deps.embedded !== undefined) {
        // One's grant is read-only on the mailbox: nothing to open here, only the way to the Courier page.
        channelsAttempt += 1;
        channels = { kind: "failed", message: CHANNELS_STANDALONE_COPY, noSpace: false, calm: true, standalone: true };
        paintChannels();
        return;
      }
      const attempt = ++channelsAttempt;
      channels = { kind: "opening" };
      paintChannels();
      let workspace: Workspace;
      try {
        workspace = await deps.openChannels(signedIn);
      } catch (error) {
        if (closed || attempt !== channelsAttempt) return;
        channels = { kind: "failed", ...channelsFailure(error) };
        paintChannels();
        return;
      }
      // Signed out, torn down or superseded while it opened: close it, never mount it.
      if (closed || attempt !== channelsAttempt) { workspace.close(); return; }
      let unmount: () => void;
      try {
        unmount = deps.mountChannels(channelsHost, workspace);
      } catch (error) {
        workspace.close();
        channelsHost.replaceChildren();
        channels = { kind: "failed", ...channelsFailure(error) };
        paintChannels();
        return;
      }
      channels = { kind: "open", workspace, unmount };
      paintChannels();
    };

    const ctx: ViewContext = {
      doc, store: signedIn.store, announcer, now,
      renderBody: (host, markdown, label) => deps.renderBody(host, markdown, label),
      refresh: () => load(),
      openThread: (ref) => { screen = "threads"; thread = ref; paint(); },
      showNeedsYou: () => { screen = "needs"; thread = undefined; paint(); },
      ...(deps.embedded === undefined ? {} : { embedded: { openStandalone: () => { deps.embedded?.openStandalone(); } } }),
    };

    const tabButtons = new Map<Screen, HTMLButtonElement>();
    const paintTabs = (): void => {
      const pending = overview?.requests.filter((card) => card.standing === "pending" && isDecidable(card.request)).length ?? 0;
      for (const tab of TABS) {
        let button = tabButtons.get(tab.id);
        if (button === undefined) {
          button = el(doc, "button", "cr-tab"); button.type = "button"; button.setAttribute("role", "tab");
          const id = tab.id;
          button.addEventListener("click", () => { screen = id; thread = undefined; paint(); });
          button.addEventListener("keydown", (event) => {
            const at = TABS.findIndex((entry) => entry.id === id);
            const next = event.key === "ArrowRight" ? at + 1 : event.key === "ArrowLeft" ? at - 1 : event.key === "Home" ? 0 : event.key === "End" ? TABS.length - 1 : undefined;
            if (next === undefined) return;
            event.preventDefault();
            const target = TABS[(next + TABS.length) % TABS.length]!;
            screen = target.id; thread = undefined; paint(); tabButtons.get(target.id)?.focus();
          });
          tabButtons.set(tab.id, button);
          tabs.append(button);
        }
        const selected = tab.id === screen;
        button.setAttribute("aria-selected", String(selected));
        button.tabIndex = selected ? 0 : -1;
        button.textContent = tab.id === "needs" && pending > 0 ? `Needs you · ${pending}` : tab.label;
        button.classList.toggle("cr-tab--attention", tab.id === "needs" && pending > 0);
        if (selected) panel.setAttribute("aria-label", tab.label);
      }
    };

    const paint = (): void => {
      paintTabs();
      channelsPanel.hidden = screen !== "channels";
      panel.hidden = screen === "channels";
      panel.setAttribute("aria-busy", String(loading));
      if (screen === "channels") return;
      if (loadError !== undefined) {
        const retry = el(doc, "button", "button button-secondary tc-button tc-button--compact", "Try again"); retry.type = "button";
        retry.addEventListener("click", () => { void load(); });
        panel.replaceChildren(status(doc, "danger", loadError), ...(loadError === NO_SPACE_COPY ? [el(doc, "p", "cr-muted cr-small", NO_SPACE_HINT)] : []), retry);
        return;
      }
      if (overview === undefined) { panel.replaceChildren(el(doc, "p", "cr-muted", "Loading your mailbox…")); return; }
      if (thread !== undefined) {
        panel.replaceChildren(
          renderThread(
            ctx,
            overview.threads.find((entry) => entry.peer === thread?.peer && entry.threadId === thread.threadId) ?? thread,
            () => { thread = undefined; paint(); },
            { sortOrder: threadSortOrder, onSortOrderChange: (order) => { threadSortOrder = order; } },
          ),
        );
        return;
      }
      panel.replaceChildren(screen === "threads" ? renderThreads(ctx, overview) : screen === "needs" ? renderNeeds(ctx, overview) : renderOrders(ctx, overview));
    };

    const load = async (): Promise<void> => {
      if (loading || closed) return;
      loading = true;
      panel.setAttribute("aria-busy", "true");
      try {
        overview = await loadOverview(signedIn.store, now());
        loadError = undefined;
      } catch (error) {
        // A refused read inside One's frame asks One once for the courier scope; the answer repaints, or ends the session.
        if (deps.embedded !== undefined && error instanceof StoreError && error.code === "denied") {
          overview = undefined; loadError = undefined; loading = false;
          deps.embedded.accessRefused();
          if (!closed) paint();
          return;
        }
        loadError = loadFailure(error);
        overview = undefined;
      } finally {
        loading = false;
      }
      if (!closed) paint();
    };

    const onVisibility = (): void => {
      if (doc.visibilityState === "hidden") { hiddenAt = now(); return; }
      // Coming back to the tab: pick up new requests, but never repaint over a decision in progress.
      const typing = Array.from(panel.querySelectorAll<HTMLTextAreaElement>(".cr-note-input")).some((field) => field.value !== "");
      if (hiddenAt !== undefined && now() - hiddenAt > REFRESH_AFTER_HIDDEN_MS && screen !== "orders" && screen !== "channels" && thread === undefined && !typing) void load();
      hiddenAt = undefined;
    };
    doc.addEventListener("visibilitychange", onVisibility);
    teardown = () => {
      closed = true;
      closeChannels();
      doc.removeEventListener("visibilitychange", onVisibility);
    };

    signOut.addEventListener("click", () => {
      if (signOut.disabled) return;
      void confirmDialog(root, {
        title: "Sign out of Courier?",
        paragraphs: [SIGN_OUT_CONFIRM_COPY, SIGN_OUT_CHANNELS_PAUSE_COPY],
        confirmLabel: "Sign out", opener: signOut,
        onConfirm: () => {
          if (signOut.disabled || closed) return;
          signOut.disabled = true; signOut.textContent = "Signing out…";
          signingOut = true;
          announcer.say("Signing out…");
          // The workspace closes before the session ends: nothing writes on a session being torn down.
          closeChannels();
          const finish = (notice: string): void => {
            signingOut = false;
            if (session === signedIn) session = undefined;
            // The page went away meanwhile: nothing to show.
            if (pageGone) return;
            showSignedOut(notice);
          };
          let ending: Promise<SignOutOutcome>;
          try { ending = signedIn.signOut(); } catch (error) { ending = Promise.reject(error); }
          void ending.then(
            (outcome) => { finish(SIGNED_OUT_NOTICES[outcome] ?? SIGNED_OUT_NOTICE); },
            () => { detachLocal(signedIn); finish(SIGN_OUT_UNCONFIRMED_NOTICE); },
          );
        },
      });
    });

    reloadSession = () => { void load(); if (channels.kind === "failed") void openChannels(); };
    paint();
    paintChannels();
    // The workspace opens with the sign-in, whichever tab is showing, so rooms, membership and local history are ready.
    // Delivery itself doesn't depend on this tab: enrolled agents exchange channel messages over the owner's TinyCloud.
    void openChannels();
    await load();
  };

  const embedded = deps.embedded;
  if (embedded === undefined) showSignedOut(undefined, deps.resume);
  else {
    // Until One answers the page keeps its loading state; if nothing comes (One shows no grant when it would have to ask) it shows the signed-out state.
    const waiting = setTimeout(() => { if (session === undefined && !pageGone) showSignedOut(); }, deps.embeddedWaitMs ?? 10_000);
    embedded.start({
      onSession: (granted) => {
        clearTimeout(waiting);
        if (pageGone) { detachLocal(granted); return; }
        session = granted; void showSignedIn(granted);
      },
      onRegranted: () => { if (!pageGone) reloadSession?.(); },
      onEnded: () => { clearTimeout(waiting); session = undefined; reloadSession = undefined; if (!pageGone) showSignedOut(); },
    });
  }
  const win = doc.defaultView;
  // M1: close, reload or navigation is local cleanup only. The owner session stays on the node (it is persisted and
  // restores on reopen), so agents keep the channel access granted from it. Only the Sign out button signs out.
  win?.addEventListener("pagehide", () => {
    if (pageGone) return;
    pageGone = true;
    generation += 1;
    teardown?.(); teardown = undefined;
    const held = session;
    session = undefined; reloadSession = undefined;
    // An explicit sign-out already in flight owns the ending; detaching under it could cut it short.
    if (!signingOut) detachLocal(held);
    embedded?.stop();
  });
  // Restored from the back/forward cache after a pagehide: this tab no longer holds a session, so start from signed out.
  win?.addEventListener("pageshow", (event) => {
    if (!pageGone || !(event as PageTransitionEvent).persisted) return;
    pageGone = false;
    showSignedOut();
  });
}
