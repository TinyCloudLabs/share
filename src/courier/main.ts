import "../email-share/sender.css";
import "./courier.css";
import { purgeLegacyReceiverStorage } from "../email-share/receiver-storage.js";
import { clearRetiredAppSignIns } from "../share/retired-app-sign-ins.js";
import { mountCourier } from "./app.js";
import { connectEmbedded, type EmbeddedCourier } from "./embedded.js";
import { savedCourierAccount, type CourierSession, type SignInProgress } from "./session.js";
import type { Workspace } from "@tinycloud/courier-channels";

// Every page on this origin drops receiver records an earlier build left in the tab.
purgeLegacyReceiverStorage();
// ...and the sign-ins the retired app runner left in this browser.
clearRetiredAppSignIns();

/**
 * Markdown from the mailbox goes through Share's one sanitising pipeline (raw
 * HTML off, DOMPurify, remote images blocked, diagrams in the isolated frame)
 * into its scriptless preview frame. If that fails for a body (too large, too
 * many nodes) the body is shown as plain text, never as markup.
 */
async function renderBody(host: HTMLElement, markdown: string, label: string): Promise<void> {
  const { renderMarkdownInto } = await import("../viewer/render.js");
  try {
    await renderMarkdownInto(host, markdown, "document");
    host.querySelector("iframe")?.setAttribute("title", label);
  } catch {
    await renderMarkdownInto(host, markdown.slice(0, 64 * 1024), "source");
  }
}

/**
 * Channels loads with the first open, not with the page: the client and its screen come in together, so the screen
 * is always there by the time the workspace it mounts exists.
 */
let channelsScreen: typeof import("./channels-screen.js") | undefined;
async function openChannels(session: Pick<CourierSession, "address" | "channels" | "owner">): Promise<Workspace> {
  const [client, screen] = await Promise.all([import("./channels-client.js"), import("./channels-screen.js")]);
  channelsScreen = screen;
  return client.openChannels(session);
}
function mountChannels(host: HTMLElement, workspace: Workspace): () => void {
  if (channelsScreen === undefined) throw new Error("courier-channels-screen-not-loaded");
  return channelsScreen.mountChannels(host, workspace);
}

const embedded = connectEmbedded(window);
const embeddedDeps = (): { embedded?: EmbeddedCourier } => (embedded === null ? {} : { embedded });

const root = document.querySelector<HTMLElement>("#courier-root");
if (root !== null) {
  // An embedded page never restores standalone credentials. A fresh visit
  // without a saved account still waits for an explicit sign-in.
  const resume = embedded === null && window.self === window.top ? savedCourierAccount() : undefined;
  const connect = async (progress: SignInProgress, saved?: NonNullable<typeof resume>): Promise<CourierSession> => {
    const [{ loadSharePublicConfig }, { signInToCourier }] = await Promise.all([import("../email-share/config.js"), import("./session.js")]);
    return signInToCourier(await loadSharePublicConfig(), progress, saved === undefined ? {} : { resume: saved });
  };
  mountCourier(root, {
    renderBody: (host, markdown, label) => { void renderBody(host, markdown, label); },
    openChannels,
    mountChannels,
    // Null outside One's frame (or under any other parent): the page then runs exactly as before.
    ...embeddedDeps(),
    signIn: (progress) => connect(progress),
    ...(resume === undefined ? {} : { resume: (progress: SignInProgress) => connect(progress, resume) }),
  });
}
