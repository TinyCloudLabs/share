// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CallbackStrategy } from "@tinycloud/sdk-core";
import type { Manifest } from "@tinycloud/web-sdk";
import { signInToCourier } from "../src/courier/session.ts";
import { COURIER_VIEW_APP_ID } from "../src/courier/scope.ts";
import { signInWithManifest } from "../src/share/openkey-session.js";
import { resetRevokeFlights } from "../src/share/revoke-flight.js";

const SENDER = "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc";

const state = vi.hoisted(() => ({
  configs: [] as Array<Record<string, unknown>>,
  signed: [] as string[],
  authorized: [] as Array<Record<string, unknown>>,
}));

vi.mock("@openkey/sdk", () => ({
  OpenKey: class {
    disconnect() {}
    async signOut() { return { requestId: "r", revoked: true }; }
    async connect() { return { address: SENDER, keyId: "key-1", keyType: "MANAGED" }; }
    async signMessage(request: { message: string }) { state.signed.push(request.message); return { address: SENDER, signature: "0x" }; }
    async authorizeTinyCloud(request: Record<string, unknown>) {
      state.authorized.push(request);
      return { protocolVersion: 1, address: SENDER, signature: "0x", signedMessage: request["siwe"], selectedActionKeys: [], permissions: [] };
    }
  },
  OpenKeyProvider: class { async request(): Promise<string> { return ""; } },
}));

// The Web SDK's sign-in as published (3.11.4): with an `openkey` client it sends that client OpenKey's authorization
// request, with the presentation envelope it builds from the configured manifest (display name and app id); without
// one it asks the sign strategy for a plain signature of the SIWE.
vi.mock("@tinycloud/web-sdk", () => ({
  TinyCloudWeb: class {
    constructor(private readonly config: Record<string, unknown>) { state.configs.push(config); }
    get sessionRestoreStatus() { return "logging-in"; }
    space() { return { kv: {} }; }
    connectWallet() {}
    async restoreSession() { return { status: "missing" }; }
    async signIn() {
      const siwe = "share.tinycloud.xyz wants you to sign in with your Ethereum account:";
      const openkey = this.config["openkey"] as { client: { authorizeTinyCloud(request: unknown, opts: unknown): Promise<unknown> }; mode?: string } | undefined;
      const manifest = this.config["manifest"] as Manifest;
      if (openkey !== undefined) {
        await openkey.client.authorizeTinyCloud({
          protocolVersion: 1,
          siwe,
          presentation: { protocolVersion: 1, displayName: manifest.name, manifestId: manifest.app_id, manifests: [{ name: manifest.name, appId: manifest.app_id, payload: manifest }] },
        }, { mode: openkey.mode ?? "popup" });
      } else {
        await (this.config["signStrategy"] as CallbackStrategy).handler({ address: SENDER, chainId: 1, message: siwe, type: "siwe", purpose: "sign-in" });
      }
      return { address: SENDER, siwe };
    }
    async signOut() {}
    async ensureOwnedSpaceHosted(name: string) { return name; }
  },
}));

const CONFIG = {
  shareOrigin: "https://share.tinycloud.xyz",
  senderBootstrapNodeOrigin: "https://tee.node.tinycloud.xyz",
  registryOrigin: "https://registry.tinycloud.xyz",
} as never;

const APP_MANIFEST: Manifest = {
  manifest_version: 1,
  app_id: "xyz.tinycloud.example",
  name: "Example",
  space: "applications",
  defaults: false,
  includePublicSpace: false,
  permissions: [{ service: "tinycloud.kv", path: "xyz.tinycloud.example/", actions: ["get"], skipPrefix: true }],
};

describe("Courier presents its manifest to OpenKey's sign-in review (TC-3506)", () => {
  beforeEach(() => {
    state.configs.length = 0;
    state.signed.length = 0;
    state.authorized.length = 0;
    resetRevokeFlights();
  });

  it("signs in through OpenKey's authorization request, which names Courier and its app id", async () => {
    const approvals: boolean[] = [];
    await signInToCourier(CONFIG, { approval: (open) => approvals.push(open), status: () => undefined });
    expect(state.configs[0]!["openkey"]).toMatchObject({ mode: "iframe" });
    expect(state.authorized).toHaveLength(1);
    expect(state.authorized[0]!["presentation"]).toMatchObject({ displayName: "TinyCloud Courier", manifestId: COURIER_VIEW_APP_ID });
    // The sign-in is not also signed as a plain message, which carries no manifest.
    expect(state.signed).toEqual([]);
    // The approval is reported to Courier's page while OpenKey is open, as a plain signature was.
    expect(approvals).toContain(true);
    expect(approvals.at(-1)).toBe(false);
  });

  it("leaves a caller that does not ask for it on the plain signature", async () => {
    await signInWithManifest({ manifest: APP_MANIFEST, config: CONFIG, includeAccountRegistryPermissions: false, autoCreateSpace: false });
    expect(state.configs[0]!["openkey"]).toBeUndefined();
    expect(state.authorized).toEqual([]);
    expect(state.signed).toHaveLength(1);
  });

  it("opens OpenKey for the authorization only when a restored session does not cover the manifest", async () => {
    await signInWithManifest({
      manifest: APP_MANIFEST,
      config: CONFIG,
      includeAccountRegistryPermissions: false,
      autoCreateSpace: false,
      presentManifest: true,
      persistSession: true,
      restoreBeforeOpenKey: true,
      sessionPrefix: "tinycloud-share-runner-test",
    });
    expect(state.authorized).toHaveLength(1);
    expect(state.authorized[0]!["presentation"]).toMatchObject({ displayName: "Example", manifestId: "xyz.tinycloud.example" });
  });
});
