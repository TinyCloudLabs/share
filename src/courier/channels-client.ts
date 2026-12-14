import { browserVault, delivery, kvTransport, ownerAccess, ownerWorkspace, pendingInvitations, type Workspace } from "@tinycloud/courier-channels";
import { channelsNodeOrigin, type ChannelsKv } from "./scope.js";
import type { ChannelsOwner } from "./session.js";

/** Channels owner actions need the signed-in standalone page; inside One's frame there is no owner access. */
export class ChannelsStandaloneRequired extends Error {
  constructor() {
    super("channels-standalone-required");
    this.name = "ChannelsStandaloneRequired";
  }
}

export interface ChannelsSession {
  readonly address: string;
  /** The agents-space kv, held to the channels paths. */
  readonly channels: ChannelsKv;
  readonly owner?: ChannelsOwner;
}

/**
 * The browser vault (MLS device and its exclusive lock) is per account AND per agents space, in its own v3
 * namespace: a device for one space is never loaded for another, and no earlier vault layout is read.
 */
export function channelsVaultNamespace(account: string, spaceId: string): string {
  if (typeof account !== "string" || !/^did:pkh:eip155:\d{1,12}:0x[0-9a-f]{40}$/.test(account)) throw new Error("channels-vault-account-invalid");
  if (typeof spaceId !== "string" || spaceId.toLowerCase() !== `tinycloud:pkh:${account.slice("did:pkh:".length)}:agents`) throw new Error("channels-vault-space-invalid");
  return `v3/${account}/${spaceId.toLowerCase()}`;
}

/**
 * A verified signed-in owner opens Channels: the engine's access binds the first owner create-once at
 * the reserved authority key and only that owner writes. Browser keys and readable history stay on this device.
 * There is no relay fallback: without owner access this refuses.
 */
export async function openChannels(session: ChannelsSession): Promise<Workspace> {
  const owner = session.owner;
  if (owner === undefined) throw new ChannelsStandaloneRequired();
  const kv = session.channels;
  if (owner.client.address.toLowerCase() !== session.address.toLowerCase()) throw new Error("channels-owner-mismatch");
  // S3: every grant's `host` is checked against the owner's expected node origin (resolved by the SDK under the
  // page's trusted config at sign-in), never against the grant's own claim.
  const access = ownerAccess(owner.client, kv, owner.account, owner.spaceId, channelsNodeOrigin(owner.host));
  const vault = await browserVault(channelsVaultNamespace(owner.account, owner.spaceId));
  try {
    const transport = Object.assign(kvTransport(kv), { access, delivery: delivery(access, "") });
    const workspace = await ownerWorkspace(transport, vault);
    return Object.assign(workspace, { pendingAgents: () => pendingInvitations(kv) });
  } catch (error) {
    vault.close();
    throw error;
  }
}
