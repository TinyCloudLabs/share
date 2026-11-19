// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://share.tinycloud.xyz/"}
import { beforeEach, describe, expect, it, vi } from "vitest";

// The REAL TinyCloudWeb is constructed from whatever the app passes; only sign-in and hosting are stubbed.
// The assertions read back what the SDK itself resolved, so an option the SDK no longer honours fails here.
const state = vi.hoisted(() => ({ instances: [] as Array<Record<string, any>> }));

vi.mock("@openkey/sdk", () => ({
  OpenKey: class {},
  OpenKeyProvider: class { constructor(..._args: unknown[]) {} },
}));

vi.mock("@tinycloud/web-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tinycloud/web-sdk")>();
  class Captured extends actual.TinyCloudWeb {
    constructor(config: ConstructorParameters<typeof actual.TinyCloudWeb>[0]) {
      super(config);
      // Sign-in is an instance field in the SDK: replace it on the instance.
      const signedIn = async () => ({ address: "0x1234567890abcdef1234567890abcdef12345678", siwe: "" });
      Object.assign(this, { signIn: signedIn, performSignIn: signedIn });
      state.instances.push(this as never);
    }
    override async ensureOwnedSpaceHosted(): Promise<string> { return "applications"; }
  }
  return { ...actual, TinyCloudWeb: Captured };
});

const BOOTSTRAP = "https://tee.node.tinycloud.xyz";
const CONFIG = { shareOrigin: "https://share.tinycloud.xyz", senderBootstrapNodeOrigin: BOOTSTRAP, registryOrigin: "https://registry.tinycloud.xyz" } as never;
const SESSION = {
  address: "0x1234567890abcdef1234567890abcdef12345678",
  auth: { keyId: "key-1" },
  openkey: { signMessage: async () => ({ address: "0x1234567890abcdef1234567890abcdef12345678", signature: "0xsigned" }) },
} as never;

describe("the SDK's effective configuration for Share", () => {
  beforeEach(() => { state.instances.length = 0; });

  it("a sender keeps the account-registry permissions it asks for once the SDK has applied its own policy", async () => {
    const { createTinyCloudClient } = await import("../src/share/openkey-session.js");
    await createTinyCloudClient(SESSION, CONFIG, () => undefined);
    const sdk = state.instances[0]! as any;
    expect(sdk.config.includeAccountRegistryPermissions).toBe(true);
    expect(sdk.bootstrapSignInPolicy().includeAccountRegistryPermissions).toBe(true);
  });

  it("a sender's unregistered owner is routed to the configured bootstrap node by the SDK itself", async () => {
    const { createTinyCloudClient } = await import("../src/share/openkey-session.js");
    await createTinyCloudClient(SESSION, CONFIG, () => undefined);
    const sdk = state.instances[0]! as any;
    await sdk._initPromise;
    expect(sdk._node.config.newUserHost).toBe(BOOTSTRAP);
    expect(sdk._node.config.tinycloudFallbackHosts).toBeUndefined();
  });
});
