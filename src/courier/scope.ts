/**
 * What the /courier session may do, and the check that holds it to that.
 *
 * The page reads the owner's own courier mailbox (the whole prefix, get and
 * list) and writes exactly two mailbox things: the person's approval decisions
 * and their standing orders. Its Channels tab, the owner's human device, gets
 * get, list and put on `xyz.tinycloud.channels/devices/` and
 * `xyz.tinycloud.channels/streams/`, and get and put on the exact key
 * `xyz.tinycloud.channels/authority/owner`. The standalone owner may also revoke grants in this space. No
 * `del`, no `metadata`, no other space, no wildcard.
 * Agent stream grants are session-key subsets issued through `scopeDelegation`.
 *
 * `COURIER_MANIFEST_SCOPE` is the generic policy `signInWithManifest` applies.
 * It cannot say "put only under two prefixes", so `assertCourierPermissions`
 * states that on the RESOLVED manifest (what the SDK will actually request,
 * defaults expanded and the prefix applied), as an exact allow-list of
 * (service, space, path, actions) tuples.
 */
import { resolveManifest, type Manifest, type PermissionEntry, type ResolvedCapabilities } from "@tinycloud/sdk-core";
import type { ManifestScope } from "../share/manifest-policy.js";

/** Where the CLI keeps the courier profile's data: the agent mailbox space and its key prefix. */
export const COURIER_SPACE = "agents";
export const COURIER_PREFIX = "xyz.tinycloud.courier/";
export const APPROVALS_PREFIX = `${COURIER_PREFIX}me/approvals/`;
export const ORDERS_PREFIX = `${COURIER_PREFIX}me/orders/`;
/** The Channels tab's device records: the only channels path the owner's human session reads or writes. */
export const CHANNELS_DEVICES_PREFIX = "xyz.tinycloud.channels/devices/";
/** Channel delivery streams: the owner reads, appends and hands agents terminal, per-channel stream grants. */
export const CHANNELS_STREAMS_PREFIX = "xyz.tinycloud.channels/streams/";
/** The reserved create-once owner binding: one exact key, never a prefix. */
export const CHANNELS_AUTHORITY_KEY = "xyz.tinycloud.channels/authority/owner";
/** Its own app id: it never overwrites another app's registry record. */
export const COURIER_VIEW_APP_ID = "xyz.tinycloud.courier.view";
export const COURIER_APP_NAME = "TinyCloud Courier";
/**
 * Prefix of the SDK's saved Courier session (`<prefix>active-address`, `<prefix><address>`), its renewal receipt and
 * the OpenKey account it belongs to. Its own, so no other sign-in on this origin reads, restores or replaces it.
 */
export const COURIER_SESSION_PREFIX = "tinycloud-courier-";

/** Thrown when the node origin handed to Channels is not a canonical https origin (loopback http allowed). */
export class ChannelsNodeOriginError extends Error {
  constructor() {
    super("channels-node-origin-invalid");
    this.name = "ChannelsNodeOriginError";
  }
}

/**
 * The owner's expected node origin, as `ownerAccess` checks every grant's `host` against it: a canonical origin
 * (scheme, host, optional port; no path, query, fragment or credentials), https, or http only on loopback for the
 * hermetic test node. Anything else throws `ChannelsNodeOriginError`.
 */
export function channelsNodeOrigin(host: unknown): string {
  if (typeof host !== "string" || host.length === 0 || host.length > 2048) throw new ChannelsNodeOriginError();
  let url: URL;
  try { url = new URL(host); } catch { throw new ChannelsNodeOriginError(); }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw new ChannelsNodeOriginError();
  // A trailing-dot host (the old `https://invalid.` placeholder) or an empty label is never a node.
  if (url.hostname.endsWith(".") || url.hostname.includes("..")) throw new ChannelsNodeOriginError();
  if (url.origin !== host) throw new ChannelsNodeOriginError();
  return url.origin;
}

export function courierManifest(): Manifest {
  return {
    manifest_version: 1,
    app_id: COURIER_VIEW_APP_ID,
    name: "TinyCloud Courier",
    description: "Read your agent threads, write your approvals and standing orders, and manage channel access.",
    space: COURIER_SPACE,
    prefix: "",
    defaults: false,
    includePublicSpace: false,
    permissions: [
      { service: "tinycloud.kv", space: COURIER_SPACE, path: COURIER_PREFIX, actions: ["get", "list"], skipPrefix: true },
      { service: "tinycloud.kv", space: COURIER_SPACE, path: APPROVALS_PREFIX, actions: ["put"], skipPrefix: true },
      { service: "tinycloud.kv", space: COURIER_SPACE, path: ORDERS_PREFIX, actions: ["put"], skipPrefix: true },
      { service: "tinycloud.kv", space: COURIER_SPACE, path: CHANNELS_DEVICES_PREFIX, actions: ["get", "list", "put"], skipPrefix: true },
      { service: "tinycloud.kv", space: COURIER_SPACE, path: CHANNELS_STREAMS_PREFIX, actions: ["get", "list", "put", "sync"], skipPrefix: true },
      { service: "tinycloud.kv", space: COURIER_SPACE, path: CHANNELS_AUTHORITY_KEY, actions: ["get", "put"], skipPrefix: true },
      { service: "tinycloud.delegation", space: COURIER_SPACE, path: "", actions: ["revoke"], skipPrefix: true },
    ],
  };
}

/** Input to `signInWithManifest`. The path entries end in `/`: they are matched on path segments. */
export const COURIER_MANIFEST_SCOPE: ManifestScope = {
  allowedSpaces: [COURIER_SPACE],
  allowedServices: ["kv", "delegation"],
  allowedActions: ["get", "list", "put", "sync", "tinycloud.delegation/revoke"],
  allowedActionPathPrefixes: [
    // The change feed is followed only on the delivery streams.
    { service: "kv", action: "sync", prefixes: [{ space: COURIER_SPACE, prefix: CHANNELS_STREAMS_PREFIX }] },
    {
      service: "kv",
      action: "put",
      prefixes: [
        { space: COURIER_SPACE, prefix: APPROVALS_PREFIX },
        { space: COURIER_SPACE, prefix: ORDERS_PREFIX },
        { space: COURIER_SPACE, prefix: CHANNELS_DEVICES_PREFIX },
        { space: COURIER_SPACE, prefix: CHANNELS_STREAMS_PREFIX },
        { space: COURIER_SPACE, prefix: CHANNELS_AUTHORITY_KEY },
      ],
    },
  ],
  allowedPathPrefixes: [
    { space: COURIER_SPACE, prefix: COURIER_PREFIX },
    { space: COURIER_SPACE, prefix: CHANNELS_DEVICES_PREFIX },
    { space: COURIER_SPACE, prefix: CHANNELS_STREAMS_PREFIX },
    { space: COURIER_SPACE, prefix: CHANNELS_AUTHORITY_KEY },
  ],
};

export class CourierManifestError extends Error {
  constructor(detail: string) {
    super(`courier-manifest-rejected: ${detail}`);
    this.name = "CourierManifestError";
  }
}

const bare = (action: string): string => action.slice(action.lastIndexOf("/") + 1);
const shortService = (service: string): string => (service.startsWith("tinycloud.") ? service.slice("tinycloud.".length) : service);

/** The exact (path, action) pairs the session may hold. Anything else, or anything missing, is refused. */
const ALLOWED: Readonly<Record<string, readonly string[]>> = {
  [COURIER_PREFIX]: ["get", "list"],
  [APPROVALS_PREFIX]: ["put"],
  [ORDERS_PREFIX]: ["put"],
  [CHANNELS_DEVICES_PREFIX]: ["get", "list", "put"],
  [CHANNELS_STREAMS_PREFIX]: ["get", "list", "put", "sync"],
  [CHANNELS_AUTHORITY_KEY]: ["get", "put"],
};

/**
 * Throws unless the RESOLVED request is exactly: kv get+list on the courier
 * prefix, kv put on `me/approvals/`, kv put on `me/orders/` and kv
 * get+list+put on the channels devices and streams prefixes, sync on streams,
 * get+put on the exact channels owner-authority key, and delegation revoke
 * at the root of the same `agents` space. A put anywhere else (`me/`, `me/approvals` without the slash,
 * a `..` path), a `del`, `metadata`, another delegation ability, another space or a
 * missing grant all fail. The SDK's own `capabilities` read is tolerated.
 */
export function assertCourierPermissions(manifest: Manifest): void {
  let resolved: ResolvedCapabilities;
  try {
    resolved = resolveManifest(manifest);
  } catch (error) {
    throw new CourierManifestError(error instanceof Error ? error.message : "the manifest did not resolve");
  }
  if (resolved.includePublicSpace) throw new CourierManifestError("public space requested");
  if (resolved.additionalDelegates.length > 0) throw new CourierManifestError("a delegate DID would receive the grant");
  const seen: Record<string, string[]> = {};
  let canRevoke = false;
  for (const resource of resolved.resources) {
    const service = shortService(resource.service);
    const actions = resource.actions.map(bare);
    if (service === "capabilities") {
      if (actions.some((action) => action !== "read")) throw new CourierManifestError("capabilities beyond read");
      continue;
    }
    const at = `${resource.service} ${resource.space} ${JSON.stringify(resource.path)}`;
    if (service === "delegation") {
      if (canRevoke || resource.space !== COURIER_SPACE || resource.path !== "" ||
          resource.actions.length !== 1 || resource.actions[0] !== "tinycloud.delegation/revoke") {
        throw new CourierManifestError(`unexpected delegation permission: ${at}`);
      }
      canRevoke = true;
      continue;
    }
    if (service !== "kv") throw new CourierManifestError(`service not allowed: ${at}`);
    if (resource.space !== COURIER_SPACE) throw new CourierManifestError(`space not allowed: ${at}`);
    const allowed = Object.hasOwn(ALLOWED, resource.path) ? ALLOWED[resource.path] : undefined;
    if (allowed === undefined) throw new CourierManifestError(`path not allowed: ${at}`);
    for (const action of actions) {
      if (!allowed.includes(action)) throw new CourierManifestError(`action ${action} not allowed: ${at}`);
    }
    seen[resource.path] = [...(seen[resource.path] ?? []), ...actions];
  }
  if (!canRevoke) throw new CourierManifestError("missing agents revoke");
  for (const [path, actions] of Object.entries(ALLOWED)) {
    const have = seen[path] ?? [];
    for (const action of actions) {
      if (!have.includes(action)) throw new CourierManifestError(`missing ${action} on ${JSON.stringify(path)}`);
    }
  }
}

/** A call the Channels tab's kv refused before it left the page. */
export class ChannelsScopeError extends Error {
  constructor() {
    super("channels-kv-out-of-scope");
    this.name = "ChannelsScopeError";
  }
}

export interface ScopedKvOptions { prefix?: string; path?: string; [option: string]: unknown }
/** The structural slice of the SDK's kv the Channels tab may use. */
export interface ChannelsKv {
  get(key: string, options?: ScopedKvOptions): Promise<unknown>;
  list(options?: ScopedKvOptions): Promise<unknown>;
  put(key: string, value: unknown, options?: ScopedKvOptions): Promise<unknown>;
  /** The SDK's `tinycloud.kv/sync` change feed. Present on the scoped kv only when the SDK kv has it. */
  changes?(options: ChannelsChangesOptions): Promise<unknown>;
}
/** The SDK's `KVChangesOptions`: `prefix` is space-relative and never joined with a configured prefix. */
export interface ChannelsChangesOptions { prefix: string; cursor?: string; limit?: number; timeout?: number; signal?: AbortSignal; [option: string]: unknown }

function cleanSegments(rest: string, allowPrefixOnly: boolean): boolean {
  if (rest === "") return allowPrefixOnly;
  const segments = (allowPrefixOnly && rest.endsWith("/") ? rest.slice(0, -1) : rest).split("/");
  return segments.every((segment) => segment !== "" && segment !== "." && segment !== "..");
}
function under(prefix: string, path: string, allowPrefixOnly: boolean): boolean {
  return path.startsWith(prefix) && cleanSegments(path.slice(prefix.length), allowPrefixOnly);
}
/** get and put: a key under devices/ or streams/, or the exact authority key. */
const keyAllowed = (key: string): boolean =>
  under(CHANNELS_DEVICES_PREFIX, key, false) || under(CHANNELS_STREAMS_PREFIX, key, false) || key === CHANNELS_AUTHORITY_KEY;
/** list: devices/ or streams/ only. The authority key is never listed. */
const listAllowed = (prefix: string): boolean => under(CHANNELS_DEVICES_PREFIX, prefix, true) || under(CHANNELS_STREAMS_PREFIX, prefix, true);
/** sync: streams/ only (the only path the manifest grants it on), never devices/ or the authority key. */
const syncAllowed = (prefix: string): boolean => under(CHANNELS_STREAMS_PREFIX, prefix, true);
const CHANGES_OPTIONS = new Set(["prefix", "cursor", "limit", "timeout", "signal"]);

/** Keys are always absolute: no per-call prefix other than "" and no path suffix. */
const absolute = (options: ScopedKvOptions | undefined): boolean =>
  options === undefined || ((options.prefix === undefined || options.prefix === "") && options.path === undefined);

/**
 * The kv the Channels tab is handed: the SDK's get, list and put, held to the
 * channels paths the manifest grants. Every call is checked before it leaves
 * the page: the key (or list prefix) must be absolute, under
 * `xyz.tinycloud.channels/devices/` or `xyz.tinycloud.channels/streams/` (or,
 * for get and put, exactly `xyz.tinycloud.channels/authority/owner`), with no
 * empty, `.` or `..` segment; the SDK's default prefix is never used. Anything
 * else rejects with `ChannelsScopeError` and reaches no node. There is no `del`.
 */
export function scopeChannelsKv(kv: ChannelsKv): ChannelsKv {
  const refuse = (): Promise<never> => Promise.reject(new ChannelsScopeError());
  const feed = typeof kv.changes === "function" ? kv.changes.bind(kv) : undefined;
  const changes = feed === undefined ? {} : {
    // The prefix is space-relative and follows whole segments: it must be streams/ or a clean path under it.
    changes: (options: ChannelsChangesOptions) => {
      if (options === null || typeof options !== "object" || typeof options.prefix !== "string" || !syncAllowed(options.prefix)) return refuse();
      if (Object.keys(options).some((name) => !CHANGES_OPTIONS.has(name))) return refuse();
      if (options.cursor !== undefined && typeof options.cursor !== "string") return refuse();
      return feed({ ...options });
    },
  };
  return Object.freeze({
    ...changes,
    get: (key: string, options?: ScopedKvOptions) =>
      typeof key === "string" && absolute(options) && keyAllowed(key) ? kv.get(key, { ...options, prefix: "" }) : refuse(),
    put: (key: string, value: unknown, options?: ScopedKvOptions) =>
      typeof key === "string" && absolute(options) && keyAllowed(key) ? kv.put(key, value, { ...options, prefix: "" }) : refuse(),
    list: (options?: ScopedKvOptions) => {
      const { prefix = "", path = "", ...rest } = options ?? {};
      if (typeof prefix !== "string" || typeof path !== "string") return refuse();
      const scoped = `${prefix}${path}`;
      if (!listAllowed(scoped)) return refuse();
      return kv.list({ ...rest, prefix: scoped });
    },
  });
}

/** The SDK's `Result` as the owner channel access reads it. */
export type SdkResult<T> = { ok: true; data: T } | { ok: false; error: { code?: string; message?: string } };
/** The node-confirmed lifecycle of one delegation (`tinycloud.delegations.status(cid)`, the SDK's `DelegationStatus`). */
export interface ChannelsDelegationStatus {
  cid: string;
  status: "active" | "revoked" | "expired" | "unavailable" | "not_found";
  exists: boolean;
  active: boolean;
  revoked: boolean;
  expired: boolean;
  [field: string]: unknown;
}

/** The slice of the real Web SDK client the owner channel access needs (`ownerAccess` in courier-channels). */
export interface DelegatingClient {
  delegateTo(did: string, permissions: PermissionEntry[], options?: Record<string, unknown>): Promise<unknown>;
  revokeDelegation(cid: string): Promise<unknown>;
  getDelegationStatus(cid: string): Promise<unknown>;
}

/** The scoped owner client: the verified signed-in address and the three delegation calls. */
export interface ChannelsOwnerClient extends DelegatingClient {
  readonly sessionDid: string;
  readonly address: string;
}

/** The longest agent stream grant the page issues: seven days, as courier-channels' `GRANT_EXPIRY_MS`. */
export const CHANNELS_GRANT_MAX_MS = 7 * 86_400_000;
const ED25519_DID = /^did:key:z6Mk[1-9A-HJ-NP-Za-km-z]{44}$/;
const CHANNEL_ID = /^[A-Za-z0-9_-]{1,128}$/;
const CID = /^[A-Za-z0-9]{8,256}$/;
const DELEGATE_OPTIONS = new Set(["expiry", "disableSubDelegation", "requireActivation", "onPrepared"]);
const kvAction = (action: unknown): string | undefined =>
  typeof action !== "string" ? undefined : action.startsWith("tinycloud.kv/") ? action.slice("tinycloud.kv/".length) : action.includes("/") ? undefined : action;
const sameActions = (actions: unknown, want: readonly string[]): boolean => {
  if (!Array.isArray(actions) || actions.length !== want.length) return false;
  const got = actions.map(kvAction);
  return got.every((a) => a !== undefined) && new Set(got).size === want.length && want.every((a) => got.includes(a));
};
const plainEntry = (entry: unknown): entry is PermissionEntry => {
  if (entry === null || typeof entry !== "object") return false;
  const e = entry as PermissionEntry & Record<string, unknown>;
  if (e.service !== "tinycloud.kv" && e.service !== "kv") return false;
  if (e.caveats !== undefined) return false;
  return Object.keys(e).every((k) => k === "service" || k === "space" || k === "path" || k === "actions" || k === "skipPrefix");
};

/**
 * Exactly one agent's grant in one channel: get+list+sync on `streams/<channel>/` and put on
 * `streams/<channel>/<agent>/`, both in this agents space, with no caveats. Anything else is refused.
 */
function exactChannelGrant(permissions: unknown, spaceId: string): boolean {
  if (!Array.isArray(permissions) || permissions.length !== 2) return false;
  if (!permissions.every(plainEntry) || !permissions.every((e) => e.space === spaceId)) return false;
  const read = permissions.find((e) => sameActions(e.actions, ["get", "list", "sync"]));
  const write = permissions.find((e) => sameActions(e.actions, ["put"]));
  if (read === undefined || write === undefined || read === write) return false;
  if (typeof read.path !== "string" || typeof write.path !== "string") return false;
  if (!read.path.startsWith(CHANNELS_STREAMS_PREFIX) || !read.path.endsWith("/")) return false;
  const channel = read.path.slice(CHANNELS_STREAMS_PREFIX.length, -1);
  if (!CHANNEL_ID.test(channel) || !write.path.startsWith(read.path) || !write.path.endsWith("/")) return false;
  const agent = write.path.slice(read.path.length, -1);
  return ED25519_DID.test(agent);
}

/** Terminal, activation-checked, at most seven days (a duration in ms, as `DelegateToOptions.expiry`). */
function exactDelegateOptions(options: unknown): boolean {
  if (options === null || typeof options !== "object" || Array.isArray(options)) return false;
  const o = options as Record<string, unknown>;
  if (Object.keys(o).some((k) => !DELEGATE_OPTIONS.has(k))) return false;
  if (o.onPrepared !== undefined && typeof o.onPrepared !== "function") return false;
  if (o.disableSubDelegation !== true || o.requireActivation !== true) return false;
  return typeof o.expiry === "number" && Number.isSafeInteger(o.expiry) && o.expiry > 0 && o.expiry <= CHANNELS_GRANT_MAX_MS;
}

/**
 * The real SDK client, held to terminal per-channel stream grants. `delegateTo` passes only an Ed25519
 * session did:key, exactly the courier-channels `channelPermissions` pair for one channel and one agent in
 * this agents space, and exactly `{expiry, disableSubDelegation: true, requireActivation: true}` (no
 * `forceWalletSign`, optional journal callback `onPrepared`, no `notBefore`). The SDK then issues it from the session key as a
 * subset of this session. `revokeDelegation` and `getDelegationStatus` take one well-formed CID.
 */
export function scopeDelegation(client: DelegatingClient, spaceId: string): DelegatingClient {
  const refuse = (): Promise<never> => Promise.reject(new ChannelsScopeError());
  return Object.freeze({
    delegateTo: (did: string, permissions: PermissionEntry[], options?: Record<string, unknown>) => {
      if (typeof did !== "string" || !ED25519_DID.test(did)) return refuse();
      if (!exactChannelGrant(permissions, spaceId) || !exactDelegateOptions(options)) return refuse();
      return client.delegateTo(
        did,
        permissions.map((entry) => ({ service: "tinycloud.kv", space: spaceId, path: entry.path, actions: [...entry.actions], skipPrefix: true })),
        { expiry: options!.expiry, disableSubDelegation: true, requireActivation: true, ...(options!.onPrepared ? { onPrepared: options!.onPrepared } : {}) },
      );
    },
    revokeDelegation: (cid: string) => (typeof cid === "string" && CID.test(cid) ? client.revokeDelegation(cid) : refuse()),
    getDelegationStatus: (cid: string) => (typeof cid === "string" && CID.test(cid) ? client.getDelegationStatus(cid) : refuse()),
  });
}
