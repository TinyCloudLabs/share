/**
 * The library session's renewal lease, from a sign-in made while Share still asked OpenKey for renewal: its owner turned
 * renewal on, the session's node admitted the lease, and Share kept it as the session's receipt (`renewal-store.ts`).
 * Share no longer asks, so this only restores such a session until its lease ends. The node stays the authority on
 * whether the lease still renews: the SDK's renewal restore asks it before it restores anything.
 */
import { parseSignedSiweCacao, pkhDid, principalDidEquals } from "@tinycloud/sdk-core";
import { parseApprovalRenewal } from "@tinycloud/share-envelope/links";
import { BrowserSessionStorage, type PersistedSessionData } from "@tinycloud/web-sdk";
import { loadRenewalReceipt } from "./renewal-store.js";

const RENEW = "tinycloud.delegation/renew";

/**
 * The lease authorization in `value` when it is a well-formed receipt for `record`'s own grant, signed by the
 * grant's owner, for that grant only; otherwise null. Never throws.
 */
export async function verifiedRenewalLease(value: unknown, record: PersistedSessionData): Promise<string | null> {
  try {
    const renewal = parseApprovalRenewal(value);
    const { receipt } = renewal;
    const grant = record.tinycloudSession;
    if (!grant || receipt.originalCid !== grant.delegationCid) return null;
    const original = await parseSignedSiweCacao(grant.delegationHeader.Authorization.replace(/^Bearer\s+/i, ""), grant.delegationCid);
    const lease = await parseSignedSiweCacao(receipt.leaseAuthorization, receipt.leaseCid);
    const target = lease.attenuation[`urn:cid:${grant.delegationCid}`];
    const caveats = target?.[RENEW];
    const originalEnd = Date.parse(original.expiresAt ?? "");
    if (
      !principalDidEquals(original.issuer, pkhDid(record.address, record.chainId)) ||
      !principalDidEquals(lease.issuer, original.issuer) ||
      lease.audience !== receipt.nodeIdentity.renewerDid ||
      lease.proofs.length !== 0 ||
      Object.keys(lease.attenuation).length !== 1 ||
      !target || Object.keys(target).length !== 1 ||
      !Array.isArray(caveats) || caveats.length !== 1 ||
      typeof caveats[0] !== "object" || caveats[0] === null || Object.keys(caveats[0]).length !== 0 ||
      Date.parse(lease.expiresAt ?? "") !== Date.parse(receipt.leaseExpiresAt) ||
      !Number.isFinite(originalEnd) || Date.parse(renewal.approvedAt) >= originalEnd
    ) {
      return null;
    }
    return receipt.leaseAuthorization;
  } catch {
    return null;
  }
}

export type RenewalRestoreStorage = Pick<BrowserSessionStorage, "activeAddressForRenewal" | "loadRenewalCandidate">;

export interface RenewalRestore {
  readonly address: string;
  readonly leaseAuthorization: string;
}

/**
 * Restore through the lease only when the saved session is past its signed end and its own receipt checks out.
 * Null otherwise: a session still inside its signed end needs no lease, and one without a receipt is left for the
 * plain restore.
 */
export async function renewalRestoreFor(
  prefix: string,
  storage: RenewalRestoreStorage = new BrowserSessionStorage({ keyPrefix: prefix }),
  receipts?: Storage,
): Promise<RenewalRestore | null> {
  const address = storage.activeAddressForRenewal();
  if (!address) return null;
  const receipt = loadRenewalReceipt(prefix, address, receipts);
  if (receipt === null) return null;
  const candidate = await storage.loadRenewalCandidate(address);
  if (candidate.status !== "renewal-candidate") return null;
  const leaseAuthorization = await verifiedRenewalLease(receipt, candidate.data);
  return leaseAuthorization ? { address, leaseAuthorization } : null;
}
