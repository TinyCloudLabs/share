import { captureAndScrubLaunch, type CapturedLaunch } from "./email-share/url.js";
import { purgeLegacyReceiverStorage } from "./email-share/receiver-storage.js";
import { clearRetiredAppSignIns } from "./share/retired-app-sign-ins.js";
import type { ResolveResult } from "./viewer/resolve.js";
import { LinkReadError } from "./short-links/resolve.js";
import { linksApiOrigin } from "./short-links/config.js";

// viewer.html is the ONLY page that loads this module, and it always declares
// <div id="viewer">. There is no non-viewer branch here on purpose: the
// recipient route must do no decorative work before its URL secret is scrubbed.
const viewerRoot = document.getElementById("viewer");

async function loadViewerStyles(): Promise<void> {
  const documentElement = document.documentElement;
  await Promise.all([
    import("./email-share/recipient.css"),
    import("./viewer/viewer.css"),
  ]);
  documentElement.classList.remove("viewer-first-paint");
}

function captureLaunch(): CapturedLaunch | undefined {
  // The complete fragment is captured and the current history entry is
  // scrubbed before any dynamic import, hydration, configuration load, or
  // network request.
  const captured = captureAndScrubLaunch(window.location, window.history);
  if (captured !== undefined && import.meta.env.VITE_SHARE_VIEWER_HERMETIC === "true" && window.location.hostname === "127.0.0.1") {
    const capturedUrl = new URL(captured.shareHref);
    captured.shareHref = `https://share.tinycloud.xyz${capturedUrl.pathname}${capturedUrl.search}${capturedUrl.hash}`;
  }
  return captured;
}

// Every boot supersedes the previous one. A superseded launch must never
// render or receive: if share B's link arrives while share A is still
// loading, boot A could otherwise finish last and show A under B's URL.
// `let` has a temporal dead zone, so this precedes the first boot call.
let launchGeneration = 0;

if (viewerRoot !== null) {
  const captured = captureLaunch();
  // Drop a receiver key record an earlier build left in this tab before anything else can read it.
  purgeLegacyReceiverStorage();
  // ...and the sign-ins the retired app runner left in this browser.
  clearRetiredAppSignIns();
  const copyrightYear = document.querySelector<HTMLElement>("#copyright-year");
  if (copyrightYear) copyrightYear.textContent = String(new Date().getFullYear());
  void loadViewerStyles();
  void bootRecipient(viewerRoot, captured);
  // A second share opened by hash-only navigation doesn't reload this module:
  // re-capture, re-scrub and boot the new link, or the viewer would keep
  // showing the first share's content. `onhashchange` (not addEventListener)
  // keeps exactly one handler if this module is ever evaluated again.
  window.onhashchange = () => {
    void bootRecipient(viewerRoot, captureLaunch());
  };
}

async function bootRecipient(root: HTMLElement, launch: CapturedLaunch | undefined, confirmed = false, generation = ++launchGeneration): Promise<void> {
  const superseded = () => generation !== launchGeneration;
  const { renderRecipientInvalid, renderRecipientLoading } = await import("./email-share/view.js");
  if (launch === undefined) {
    if (superseded()) return;
    renderRecipientLoading(root);
    const { renderLinkNeeded } = await import("./viewer/ui.js");
    renderLinkNeeded(root);
    return;
  }
  // A link is read only after a click: nothing is fetched or opened before it.
  if (launch.kind === "link" && !confirmed) {
    const { renderOpenConfirm } = await import("./short-links/views.js");
    await renderOpenConfirm(root);
  }
  if (superseded()) return;
  renderRecipientLoading(root);
  let retryHref: string | undefined;
  try {
    const [config, { presentShare }, { createSaveToTinyCloud }] = await Promise.all([
      import("./email-share/config.js"),
      import("./viewer/present.js"),
      import("./viewer/save-copy.js"),
    ]);
    const shareHref = launch.shareHref;
    launch.shareHref = "";
    retryHref = shareHref;
    const shareConfig = await config.loadSharePublicConfig();
    // Only builds the function Save calls. OpenKey and the account SDK load on that click, never before.
    const saveToTinyCloud = createSaveToTinyCloud(shareConfig);
    if (launch.kind === "bearer") {
      const { receiveNativeBearerAccess } = await import("./viewer/native-bearer.js");
      // The fragment was already captured and scrubbed before config or this
      // SDK construction. Receiving the capability is the first network work.
      const access = await receiveNativeBearerAccess(shareHref);
      if (superseded()) return;
      const { presentationEnvelope } = await import("./viewer/resolve.js");
      await presentShare(root, {
        state: "ok",
        access: "bearer",
        senderVerified: false,
        contentBytes: access.bytes,
        envelope: presentationEnvelope({
          protocol: "tinycloud-share",
          version: 1,
          shareId: access.path,
          origin: shareConfig.shareOrigin,
          target: { kind: "bearer", origin: access.ownerNodeOrigin, nodeAudience: "", spaceId: access.spaceId },
          resource: { kind: "exact", path: access.path },
          actions: ["tinycloud.kv/get"],
          display: access.path.split("/").at(-1) === undefined ? {} : { filename: access.path.split("/").at(-1)! },
          expiresAt: access.expiresAt,
        }),
      }, { shareUrl: shareHref, saveToTinyCloud });
      return;
    }
    // The link reader checks the record; a share is then received from the same link.
    const { resolveLink } = await import("./short-links/resolve.js");
    const link = await resolveLink(shareHref, { trustedOrigins: [shareConfig.shareOrigin], apiOrigin: linksApiOrigin() });
    if (superseded()) return;
    if (link.type === "courier") {
      const { renderCourierRecord } = await import("./short-links/views.js");
      renderCourierRecord(root);
      return;
    }
    const { resolveShare } = await import("./viewer/resolve.js");
    const resolved: ResolveResult = await resolveShare(shareHref, { expectedOrigin: shareConfig.shareOrigin, apiOrigin: linksApiOrigin() });
    if (superseded()) return;
    // Accountless receive is an SDK contract.  Share hosts only its inline UI
    // and renders the locally decrypted result; the SDK performs embedded Node
    // policy admission followed by generic /delegate and /invoke.
    if (shareConfig.accountlessReceiverEnabled === true && resolved.state === "policy-authorization-required") {
      const { receiveWithSdk } = await import("./viewer/sdk-accountless-receiver.js");
      const { availabilityTarget } = await import("./email-share/share-status.js");
      const accountlessEnvelope = resolved.envelope;
      await receiveWithSdk({
        root,
        shareUrl: shareHref,
        config: shareConfig,
        availability: availabilityTarget(accountlessEnvelope),
        invitation: {
          ...(accountlessEnvelope.display.filename === undefined ? {} : { filename: accountlessEnvelope.display.filename }),
          expiresAt: accountlessEnvelope.expiry,
          actions: accountlessEnvelope.actions,
        },
        onComplete: async (content) => {
          if (superseded()) return;
          await presentShare(root, {
            state: "ok",
            access: "policy",
            envelope: accountlessEnvelope,
            senderVerified: true,
            contentBytes: content.bytes,
          }, { shareUrl: shareHref, saveToTinyCloud });
        },
      });
      return;
    }
    await presentShare(root, resolved, { shareUrl: shareHref, saveToTinyCloud });
  } catch (error) {
    if (superseded()) return;
    console.debug("tinycloud share: recipient request failed");
    // Bearer links fail with a typed reason; revoked, expired and unavailable
    // each get their own screen, and nothing from the share is ever shown.
    const href = retryHref;
    // A retry re-runs the SAME launch's generation: a newer link supersedes
    // it too, so a stale Try-again can never revive an older share.
    const retry = href === undefined ? undefined : (): void => { void bootRecipient(root, { ...launch, shareHref: href }, true, generation); };
    const { NativeBearerError } = await import("./viewer/native-bearer.js");
    if (error instanceof NativeBearerError && error.reason !== "unverified") {
      const { renderShareUnavailable } = await import("./viewer/ui.js");
      renderShareUnavailable(root, error.reason, error.expiresAt, retry);
      return;
    }
    if (error instanceof Error && error.name === "ShareReceiverKeyUnavailableError") {
      renderRecipientInvalid(root, "This browser can’t create the private key needed to open this file. Nothing was opened. Open the link in a current version of Chrome, Edge, Firefox or Safari.");
      return;
    }
    if (error instanceof Error && error.name === "ShareReceiverSessionEndedError") {
      renderRecipientInvalid(root, "Your verification on this page has ended. Open the link from your email again and verify again.");
      return;
    }
    if (error instanceof LinkReadError && error.kind === "not-found") {
      // One screen for every refusal the link or its record decides.
      const { renderViewerState } = await import("./viewer/ui.js");
      renderViewerState(root, { state: "fetch-failed", detail: "share unavailable" });
      return;
    }
    if (error instanceof LinkReadError) {
      const { renderShareUnavailable } = await import("./viewer/ui.js");
      renderShareUnavailable(root, "unavailable", undefined, retry);
      return;
    }
    if (error instanceof Error && /unavailable|capability|config|binding/.test(error.message)) {
      const { renderShareUnavailable } = await import("./viewer/ui.js");
      renderShareUnavailable(root, "unavailable", undefined, retry);
      return;
    }
    renderRecipientInvalid(root, "This invitation could not be verified. Ask the sender for a fresh invitation.");
  }
}
