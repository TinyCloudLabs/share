/**
 * The page's sign-in: one adapter over Share's reusable `signInWithManifest`.
 *
 * The session is only the courier manifest (see scope.ts) plus the SDK's
 * capabilities/read entry for agents. The Channels tab gets the same session's
 * kv, held to the channels devices, streams and owner-authority paths
 * (`scopeChannelsKv`), and the verified owner identity with a delegation-guarded
 * client (`ChannelsOwner`). Account registry grants, space creation
 * and account hosting are disabled. An absent agents space is
 * shown as no-space, with setup left to `tc courier init` on the user's machine.
 *
 * Lifetime (M1, M2): the owner session lasts 30 days (Share's `SIGN_IN_SESSION_MS`), is saved
 * on this device under `COURIER_SESSION_PREFIX` through OpenKey's versioned sign-in, and may renew through an
 * owner-approved lease. Agents' seven-day channel tickets are child delegations of it, so they keep their full
 * length. Two endings, never mixed:
 * - `detach()` (the page going away): local only. No sign-out, no `/session/retire`; the saved session, its renewal
 *   receipt and every agent ticket stay in force, and the next sign-in restores the session with no new approval.
 * - `signOut()` (the explicit, confirmed Sign out): ends the session on the node, clears what this device saved and
 *   asks OpenKey to end its sign-in. Existing tickets remain valid until revoked or expired. Renewal requires sign-in.
 */
import type { AuthResult } from "@openkey/sdk";
import type { SharePublicConfig } from "../email-share/config.js";
import { endSenderSession, type SignOutOutcome } from "../share/sender-chrome.js";
import type { ApprovalGuard, ManifestSignIn, OpenKeyShareSession, ShareTinyCloud, WalletApprovalFailure } from "../share/openkey-session.js";
import { withWalletApproval } from "../share/revoke-flight.js";
import { clearRenewalReceipt, renewalReceiptRunning } from "../share/renewal-store.js";
import { CHANNELS_AUTHORITY_KEY, COURIER_APP_NAME, COURIER_MANIFEST_SCOPE, COURIER_SESSION_PREFIX, COURIER_SPACE, assertCourierPermissions, channelsNodeOrigin, courierManifest, scopeChannelsKv, scopeDelegation, type ChannelsKv, type ChannelsOwnerClient, type DelegatingClient } from "./scope.js";
import { createKvStore, type CourierStore } from "./store.js";

export interface CourierSession {
  readonly address: string;
  readonly store: CourierStore;
  /** The agents-space kv for the Channels tab: held to the granted channels paths (`scopeChannelsKv`). */
  readonly channels: ChannelsKv;
  /**
   * Present only for a verified, signed-in OpenKey owner in this tab: what the Channels owner access binds to.
   * Absent inside One's frame, where Channels owner actions open the standalone page instead.
   */
  readonly owner?: ChannelsOwner;
  /**
   * Explicit-sign-out cleanup: closes OpenKey flows and ends the SDK session (on the node too), clearing what this
   * device saved. Never for a page going away: that is `detach()`. Safe to call twice; never rejects.
   */
  dispose(): Promise<void>;
  /**
   * The page going away (pagehide, reload, close): local cleanup only. Never signs out and never asks the node to
   * retire the session, so agents' channel tickets derived from it stay in force and the session restores on reopen.
   * Synchronous, idempotent, never throws.
   */
  detach(): void;
  /** Ends the SDK session, then OpenKey's own sign-in when this tab holds one (see `endSenderSession`). */
  signOut(): Promise<SignOutOutcome>;
}

/** The owner side of Channels, built only from the verified session. */
export interface ChannelsOwner {
  /** Lower case `did:pkh:eip155:<chain>:<address>` of the signed-in owner. */
  readonly account: string;
  /** The fully resolved agents space id of that owner. */
  readonly spaceId: string;
  /** The real SDK client with the verified address, held to terminal per-channel stream grants in `spaceId`. */
  readonly client: ChannelsOwnerClient;
  /**
   * The owner's expected node origin (S3): the node the SDK resolved for this session under the page's trusted config
   * (registry and bootstrap node). `ownerAccess` checks every grant's `host` against it, never against the grant itself.
   */
  readonly host: string;
}

/**
 * Builds the owner identity from the session, or throws: no partial or guessed identity. `address` is the
 * OpenKey-verified signer; `clientAddress` is what the SDK client is signed in as. They must be the same account.
 * `host` is the expected node origin, a canonical https origin (loopback http for the hermetic node).
 */
export function channelsOwnerOf(address: string, chainId: number | undefined, spaceId: string, client: DelegatingClient & { readonly sessionDid: string }, clientAddress: string | undefined, host: string): ChannelsOwner {
  if (typeof address !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error("courier-owner-address-invalid");
  if (typeof clientAddress !== "string" || clientAddress.toLowerCase() !== address.toLowerCase()) throw new Error("courier-owner-client-mismatch");
  if (typeof chainId !== "number" || !Number.isSafeInteger(chainId) || chainId <= 0) throw new Error("courier-owner-chain-missing");
  const lower = address.toLowerCase();
  const expected = `tinycloud:pkh:eip155:${String(chainId)}:${lower}:${COURIER_SPACE}`;
  if (typeof spaceId !== "string" || spaceId.toLowerCase() !== expected) throw new Error("courier-owner-space-mismatch");
  let origin: string;
  try { origin = channelsNodeOrigin(host); } catch { throw new Error("courier-owner-host-invalid"); }
  const scoped = scopeDelegation(client, spaceId);
  const owned: ChannelsOwnerClient = Object.freeze({
    address: lower,
    get sessionDid() { return client.sessionDid; },
    delegateTo: scoped.delegateTo,
    revokeDelegation: scoped.revokeDelegation,
    getDelegationStatus: scoped.getDelegationStatus,
  });
  return Object.freeze({ account: `did:pkh:eip155:${String(chainId)}:${lower}`, spaceId, client: owned, host: origin });
}

/**
 * The SDK's unrouted default host. With no `tinycloudHosts` (registry routing), `TinyCloudNode` keeps it as
 * `config.host` and stamps it on every `PortableDelegation`, though activation goes to the routed node.
 */
export const SDK_UNROUTED_HOST = "https://node.tinycloud.xyz";

/** The session's node changed (or stopped resolving) after sign-in: no grant is issued or handed on. */
export class ChannelsNodeMovedError extends Error {
  constructor(options?: { readonly cause?: unknown }) {
    super("courier-owner-node-moved", options);
    this.name = "ChannelsNodeMovedError";
  }
}

/**
 * N2: the delegation as the routed node would describe it. `host` is envelope metadata (outside the signed UCAN; the
 * CID covers only the Authorization header), and the SDK stamps its unrouted default there. Only exactly recognized
 * SDK stamps are rewritten to `origin`: an absent host, `SDK_UNROUTED_HOST`, or the page's configured bootstrap node.
 * Any other host (a rogue one) is returned untouched, so `ownerAccess` still refuses it. Never mutates its input: a
 * rewrite is a shallow copy.
 */
export function routedDelegation<T>(delegation: T, origin: string, bootstrap?: string): T {
  if (delegation === null || typeof delegation !== "object" || Array.isArray(delegation)) return delegation;
  const host = (delegation as { readonly host?: unknown }).host;
  if (host === origin) return delegation;
  const recognized = host === undefined || host === SDK_UNROUTED_HOST || (typeof bootstrap === "string" && bootstrap.length > 0 && host === bootstrap);
  return recognized ? ({ ...delegation, host: origin } as T) : delegation;
}

type DelegateTo = DelegatingClient["delegateTo"];

/**
 * N2: the SDK's `delegateTo`, held to the node this session was routed to (`origin`, already canonical). The live
 * route is re-checked before delegating, inside `onPrepared` before the caller journals the grant, and on the
 * result; a drift or failure to resolve fails closed (`ChannelsNodeMovedError`). The delegation handed to the
 * caller's `onPrepared` and the returned `delegation` are normalized by `routedDelegation`. The caller's options and
 * the SDK's objects are never mutated.
 */
export function routedDelegateTo(
  delegateTo: DelegateTo,
  activeNode: () => Promise<{ readonly origin: string }>,
  origin: string,
  bootstrap?: string,
): DelegateTo {
  const checkRoute = async (): Promise<void> => {
    let live: string;
    try { live = channelsNodeOrigin((await activeNode()).origin); } catch (error) { throw new ChannelsNodeMovedError({ cause: error }); }
    if (live !== origin) throw new ChannelsNodeMovedError();
  };
  return async (did, permissions, delegateOptions) => {
    await checkRoute();
    const onPrepared = delegateOptions?.onPrepared;
    const options = typeof onPrepared === "function"
      ? {
          ...delegateOptions,
          onPrepared: async (prepared: unknown) => {
            await checkRoute();
            await (onPrepared as (d: unknown) => Promise<void>)(routedDelegation(prepared, origin, bootstrap));
          },
        }
      : delegateOptions;
    const result = await delegateTo(did, permissions, options);
    await checkRoute();
    if (result === null || typeof result !== "object" || !("delegation" in result)) return result;
    const delegation = routedDelegation(result.delegation, origin, bootstrap);
    return delegation === result.delegation ? result : { ...result, delegation };
  };
}

export interface SignInProgress {
  /** True while an OpenKey approval is open, false when it closes. */
  approval(open: boolean): void;
  status(message: string): void;
}

export type SignInFailureReason = WalletApprovalFailure | "busy" | "failed";

export class CourierSignInError extends Error {
  readonly reason: SignInFailureReason;
  constructor(reason: SignInFailureReason, options?: { readonly cause?: unknown }) {
    super(`courier-sign-in-${reason}`, options);
    this.name = "CourierSignInError";
    this.reason = reason;
  }
}

/** A person's own choice, an unanswered window or a second request is not a fault: a quiet note, not an alert. */
export function signInFailureMessage(error: unknown): { readonly message: string; readonly neutral: boolean } {
  const reason: SignInFailureReason = error instanceof CourierSignInError ? error.reason : "failed";
  switch (reason) {
    case "cancelled": return { message: "Sign-in cancelled.", neutral: true };
    case "timeout": return { message: "OpenKey didn't answer in time. Try again.", neutral: true };
    case "busy": return { message: "Another OpenKey request is waiting. Finish or cancel it, then try again.", neutral: true };
    case "wrong-account": return { message: "That approval came from a different account than the one signed in. Try again.", neutral: false };
    default: return { message: "We couldn't sign you in. Try again.", neutral: false };
  }
}

function guardReason(error: unknown): SignInFailureReason | undefined {
  if (!(error instanceof Error)) return undefined;
  if (error.message === "revoke-approval-abandoned") return "timeout";
  if (error.message === "revoke-another-approval") return "busy";
  return undefined;
}

/** Not an address, so it never meets the SDK's `<prefix><address>` records. */
const ACCOUNT_KEY = `${COURIER_SESSION_PREFIX}openkey-account`;

/**
 * The OpenKey account of an unexpired Courier session saved on this device (or one past its signed end whose renewal
 * lease still runs), or undefined. Public data only (address, key id, key type). It only decides whether the page may
 * resume without reconnecting OpenKey (`signInToCourier(config, progress, { resume })`): the SDK still decides whether
 * the saved session is restored, and the node whether it is still accepted. Reads the Web SDK's saved-session layout.
 */
export function savedCourierAccount(storage?: Pick<Storage, "getItem">): AuthResult | undefined {
  try {
    const store = storage ?? window.localStorage;
    const address = store.getItem(`${COURIER_SESSION_PREFIX}active-address`);
    if (address === null) return undefined;
    const record: unknown = JSON.parse(store.getItem(`${COURIER_SESSION_PREFIX}${address}`) ?? "null");
    const expiresAt = typeof record === "object" && record !== null && "expiresAt" in record && typeof record.expiresAt === "string" ? Date.parse(record.expiresAt) : Number.NaN;
    if (!(Number.isFinite(expiresAt) && (expiresAt > Date.now() || renewalReceiptRunning(COURIER_SESSION_PREFIX, address, store)))) return undefined;
    const account: unknown = JSON.parse(store.getItem(ACCOUNT_KEY) ?? "null");
    if (typeof account !== "object" || account === null || !("address" in account) || !("keyId" in account) || !("keyType" in account)) return undefined;
    const { address: accountAddress, keyId, keyType } = account;
    if (typeof accountAddress !== "string" || accountAddress.toLowerCase() !== address.toLowerCase() || typeof keyId !== "string" || (keyType !== "MANAGED" && keyType !== "EXTERNAL")) return undefined;
    return { address: accountAddress, keyId, keyType };
  } catch {
    return undefined;
  }
}

function saveCourierAccount(auth: AuthResult): void {
  try { window.localStorage.setItem(ACCOUNT_KEY, JSON.stringify({ address: auth.address, keyId: auth.keyId, keyType: auth.keyType })); } catch { /* Not saved: the next load connects OpenKey. */ }
}

/** Forgets what Courier kept beside the SDK's saved session: the OpenKey account and the renewal receipt. Never throws. */
export function forgetCourierAccount(): void {
  try { window.localStorage.removeItem(ACCOUNT_KEY); } catch { /* Blocked storage holds nothing to forget. */ }
  clearRenewalReceipt(COURIER_SESSION_PREFIX);
}

/** Errors that mean the signed-in session is not this owner's: it is signed out, not kept. */
const IDENTITY_FAILURE = /^courier-owner-(address-invalid|client-mismatch|chain-missing|space-mismatch)$/;

function closeFlows(session: OpenKeyShareSession | undefined): void {
  try { session?.openkey.disconnect(); } catch { /* Nothing was open. */ }
}

export interface CourierSignInOptions {
  /** A saved account (`savedCourierAccount()`): resume without opening OpenKey. A signature asked for later still opens it. */
  readonly resume?: AuthResult;
}

/** Called by the Sign in click (or a resume of a saved session), never before: OpenKey and the Web SDK load on demand. */
export async function signInToCourier(config: SharePublicConfig, progress: SignInProgress, options: CourierSignInOptions = {}): Promise<CourierSession> {
  // Fail closed: the manifest this page signs is checked, resolved, against its own allow-list first.
  const manifest = courierManifest();
  assertCourierPermissions(manifest);
  let client: ShareTinyCloud | undefined;
  let observed: SignInFailureReason | undefined;
  let takeFailure: ((tinycloud: ShareTinyCloud) => WalletApprovalFailure | undefined) | undefined;
  const guardApproval: ApprovalGuard = async (wait, info) => {
    try {
      return await withWalletApproval({ setApproval: (open) => progress.approval(open) }, () => wait(), info);
    } catch (error) {
      observed ??= guardReason(error);
      throw error;
    }
  };
  let signedIn: ManifestSignIn | undefined;
  // A reopened OpenKey (resume) is this adapter's to close: the helper closes only connections it opened itself.
  let reopened: OpenKeyShareSession | undefined;
  try {
    // Dynamic on purpose (as the viewer's Save does): the signed-out page must not load OpenKey or the account SDK before the click.
    const openkey = await import("../share/openkey-session.js");
    takeFailure = openkey.takeWalletApprovalFailure;
    if (options.resume !== undefined) reopened = openkey.reopenOpenKey(options.resume, COURIER_APP_NAME);
    signedIn = await openkey.signInWithManifest({
      manifest,
      ...COURIER_MANIFEST_SCOPE,
      config,
      // The branch alias and the immutable Pages URL serve the same preview build.
      // Bind only Courier sign-in to the address in the browser.
      ...(import.meta.env.COURIER_PAGES_PREVIEW === "true" &&
        /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.share-2fz\.pages\.dev$/.test(location.origin)
        ? { domain: location.hostname } : {}),
      appName: COURIER_APP_NAME,
      ...(reopened === undefined ? {} : { session: reopened }),
      // M1/M2: saved on this device for 30 days (Share's sign-in tier) with OpenKey's renewal offer, so closing or
      // reloading the tab keeps the parent authority of every agent ticket intact and restores without a new approval.
      sessionPrefix: COURIER_SESSION_PREFIX,
      persistSession: true,
      expiry: openkey.SIGN_IN_SESSION_MS,
      versionedSignIn: true,
      renewal: true,
      hostSpaces: [],
      includeAccountRegistryPermissions: false,
      autoCreateSpace: false,
      guardApproval,
      onStatus: progress.status,
      onClient: (created) => { client = created; },
      // Without registry grants the helper's own check cannot run: one read of the owner binding key (granted get)
      // asks the node whether a restored session is still accepted. Only a 401 refuses it.
      restoredSessionCheck: (tinycloud) => (tinycloud.space(COURIER_SPACE).kv as unknown as ProbeKv).get(CHANNELS_AUTHORITY_KEY, { prefix: "" }),
    });
    const space = signedIn.tinycloud.space(COURIER_SPACE);
    const kv = space.kv;
    const connected = signedIn;
    const session = connected.session;
    if (session === undefined) throw new Error("courier-openkey-session-missing");
    const tinycloud = connected.tinycloud;
    // S3: the expected node origin is the one the SDK resolved for this session from the page's trusted config
    // (registry and bootstrap node), never a grant's own `host`.
    const node = await tinycloud.activeNodeIdentity();
    let origin: string;
    try { origin = channelsNodeOrigin(node.origin); } catch { throw new Error("courier-owner-host-invalid"); }
    // Read the current session key even if the SDK rotates it between operations.
    const owner = channelsOwnerOf(session.address, tinycloud.chainId(), space.id, {
      get sessionDid() {
        const did = tinycloud.sessionDid || tinycloud.credentialHolderDid;
        return (did ?? "").split("#", 1)[0] ?? "";
      },
      delegateTo: routedDelegateTo(
        (did, permissions, delegateOptions) => tinycloud.delegateTo(did, permissions, delegateOptions as Parameters<typeof tinycloud.delegateTo>[2]),
        () => tinycloud.activeNodeIdentity(),
        origin,
        config.senderBootstrapNodeOrigin,
      ),
      revokeDelegation: (cid) => tinycloud.delegations.revoke(cid, { targetSpaceId: space.id }),
      getDelegationStatus: (cid) => tinycloud.delegations.status(cid),
    }, tinycloud.address(), origin);
    saveCourierAccount(session.auth);
    let detached = false;
    const detach = (): void => {
      if (detached) return;
      detached = true;
      try { connected.detach(); } catch { /* Local cleanup is best effort. */ }
      closeFlows(reopened);
    };
    return {
      address: session.address,
      store: createKvStore(kv),
      channels: scopeChannelsKv(kv as unknown as ChannelsKv),
      owner,
      dispose: async () => {
        forgetCourierAccount();
        await connected.dispose();
        closeFlows(reopened);
      },
      detach,
      // Explicit Sign out: what this device kept goes first (so nothing renews or resumes), then the SDK session on the
      // node, then OpenKey's own sign-in (it also stops any renewal lease OpenKey holds), whether connected or reopened.
      signOut: async () => {
        forgetCourierAccount();
        try { return await endSenderSession({ session, tinycloud }); } finally { detach(); }
      },
    };
  } catch (error) {
    // A failure after the session was signed or restored keeps it on the node and on this device (a transient node or
    // network failure must never retire it and interrupt renewal); only an identity mismatch signs it out.
    if (signedIn !== undefined) {
      if (error instanceof Error && IDENTITY_FAILURE.test(error.message)) {
        forgetCourierAccount();
        await signedIn.dispose();
      } else signedIn.detach();
    }
    closeFlows(reopened);
    // The SDK folds a plain `{ code }` rejection from OpenKey into "[object Object]", so ask what the approval itself said.
    const reason = observed ?? (client === undefined ? undefined : takeFailure?.(client)) ?? "failed";
    throw new CourierSignInError(reason, { cause: error });
  }
}

/** The SDK kv's `get` as the restore check calls it: `{ ok, error }`, never a throw for a refusal. */
interface ProbeKv {
  get(key: string, options: { prefix: string }): Promise<{ readonly ok: boolean; readonly error?: unknown }>;
}
