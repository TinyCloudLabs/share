// @vitest-environment node
import { beforeEach, describe, expect, it } from "vitest";
import type { PersistedSessionData } from "@tinycloud/web-sdk";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { renewalRestoreFor, verifiedRenewalLease } from "../src/share/renewal-receipt.js";
import { clearRenewalReceipt, loadRenewalReceipt, renewalReceiptRunning, saveRenewalReceipt } from "../src/share/renewal-store.js";
import { fixture, iso, originalEnd, OTHER_RENEWER } from "./renewal-fixture.js";

const PREFIX = "tinycloud-share-library-";

// The SIWE fixtures are CBOR built from node byte arrays, which jsdom's realm would not accept: this file runs under node with a small storage.
beforeEach(() => {
  const values = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
  Object.defineProperty(globalThis, "window", { value: { localStorage }, configurable: true });
});

describe("a renewal receipt is checked against the saved session record", () => {
  it("yields the lease for the saved grant, signed by its owner for that grant's renewal alone", async () => {
    const { record, receipt, lease } = await fixture();
    expect(await verifiedRenewalLease(receipt, record)).toBe(lease.authorization);
  });

  it("refuses a lease for another session", async () => {
    const { record, receipt } = await fixture();
    const other = await fixture();
    expect(await verifiedRenewalLease(other.receipt, record)).toBeNull();
    expect(await verifiedRenewalLease({ ...receipt, receipt: { ...receipt.receipt, originalCid: other.record.tinycloudSession!.delegationCid } }, record)).toBeNull();
  });

  it("refuses a lease another wallet signed", async () => {
    const { record, receipt } = await fixture({ leaseSigner: privateKeyToAccount(generatePrivateKey()) });
    expect(await verifiedRenewalLease(receipt, record)).toBeNull();
  });

  it("refuses a lease whose grant owner is not the saved session's account", async () => {
    const { record, receipt } = await fixture();
    const someoneElse = privateKeyToAccount(generatePrivateKey()).address;
    expect(await verifiedRenewalLease(receipt, { ...record, address: someoneElse })).toBeNull();
  });

  it("refuses a lease that grants more than renewing that grant", async () => {
    const { record, receipt } = await fixture({ extraAbility: true });
    expect(await verifiedRenewalLease(receipt, record)).toBeNull();
  });

  it("refuses a lease that names a renewer other than the receipt's", async () => {
    const { record, receipt } = await fixture({ leaseAudience: OTHER_RENEWER });
    expect(await verifiedRenewalLease(receipt, record)).toBeNull();
  });

  it("refuses a receipt approved after the grant ended", async () => {
    const late = iso(originalEnd + 1000);
    const { record, receipt } = await fixture({ approvedAt: late });
    expect(await verifiedRenewalLease({ ...receipt, approvedAt: late }, record)).toBeNull();
  });

  it("refuses what is not a receipt at all", async () => {
    const { record } = await fixture();
    expect(await verifiedRenewalLease({ version: 1 }, record)).toBeNull();
    expect(await verifiedRenewalLease(null, record)).toBeNull();
  });
});

describe("a restore through the lease", () => {
  function storage(status: "loaded" | "renewal-candidate" | "missing", record: PersistedSessionData, active?: string) {
    return {
      activeAddressForRenewal: () => active,
      loadRenewalCandidate: async () => status === "missing" ? { status, data: null } : { status, data: record },
    } as Parameters<typeof renewalRestoreFor>[1];
  }

  it("happens only once the saved session is past its end and its receipt checks out", async () => {
    const { owner, record, receipt, lease } = await fixture();
    saveRenewalReceipt(PREFIX, owner.address, receipt);
    expect(await renewalRestoreFor(PREFIX, storage("renewal-candidate", record, owner.address))).toEqual({ address: owner.address, leaseAuthorization: lease.authorization });
    expect(await renewalRestoreFor(PREFIX, storage("loaded", record, owner.address))).toBeNull();
    expect(await renewalRestoreFor(PREFIX, storage("missing", record, owner.address))).toBeNull();
  });

  it("does not happen without a receipt, or with a receipt kept for another account", async () => {
    const { owner, record, receipt } = await fixture();
    expect(await renewalRestoreFor(PREFIX, storage("renewal-candidate", record, owner.address))).toBeNull();
    saveRenewalReceipt(PREFIX, privateKeyToAccount(generatePrivateKey()).address, receipt);
    expect(await renewalRestoreFor(PREFIX, storage("renewal-candidate", record, owner.address))).toBeNull();
  });

  it("does not happen once the receipt is cleared with the session", async () => {
    const { owner, record, receipt } = await fixture();
    saveRenewalReceipt(PREFIX, owner.address, receipt);
    clearRenewalReceipt(PREFIX);
    expect(await renewalRestoreFor(PREFIX, storage("renewal-candidate", record, owner.address))).toBeNull();
  });

  it("is tried by the page only while the receipt's lease end has not passed", async () => {
    const { owner, receipt } = await fixture();
    saveRenewalReceipt(PREFIX, owner.address, receipt);
    expect(renewalReceiptRunning(PREFIX, owner.address)).toBe(true);
    saveRenewalReceipt(PREFIX, owner.address, { ...receipt, receipt: { ...receipt.receipt, leaseExpiresAt: iso(Date.now() - 1000) } });
    expect(renewalReceiptRunning(PREFIX, owner.address)).toBe(false);
  });
});
