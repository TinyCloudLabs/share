import { describe, expect, it } from "vitest";
import type { Manifest } from "@tinycloud/sdk-core";

import { assertManifestInScope, ManifestRejectedError } from "../src/share/manifest-policy.ts";
import {
  APPROVALS_PREFIX, CHANNELS_DEVICES_PREFIX, COURIER_MANIFEST_SCOPE, COURIER_PREFIX, COURIER_SPACE, ORDERS_PREFIX,
  ChannelsScopeError, assertCourierPermissions, courierManifest, CourierManifestError, scopeChannelsKv,
} from "../src/courier/scope.ts";

type Permission = NonNullable<Manifest["permissions"]>[number];
const base = (): Permission[] => [...(courierManifest().permissions ?? [])];
const withPermissions = (permissions: Permission[]): Manifest => ({ ...courierManifest(), permissions });
const kv = (path: string, actions: string[], space: string = COURIER_SPACE): Permission => ({ service: "tinycloud.kv", space, path, actions, skipPrefix: true });

describe("the courier session's requested authority", () => {
  it("is exactly: get+list on the courier prefix, put on approvals/ and put on orders/", () => {
    expect(() => assertCourierPermissions(courierManifest())).not.toThrow();
    // and it satisfies the generic scope the shared sign-in helper applies before OpenKey opens
    expect(() => assertManifestInScope(courierManifest(), COURIER_MANIFEST_SCOPE, "0x0000000000000000000000000000000000000001")).not.toThrow();
    expect(courierManifest().defaults).toBe(false);
    expect(courierManifest().includePublicSpace).toBe(false);
  });

  it("requires only revoke on the agents space for standalone delegation management", () => {
    const permissions = base().filter(p => p.service !== "tinycloud.delegation");
    const revoke = { service: "tinycloud.delegation", space: COURIER_SPACE, path: "", actions: ["revoke"], skipPrefix: true };
    expect(base().filter(p => p.service === "tinycloud.delegation")).toEqual([revoke]);
    expect(() => assertCourierPermissions(withPermissions(permissions))).toThrow(CourierManifestError);
    for (const change of [
      ...["list", "status", "renew", "*", "kv/revoke"].map(action => ({ actions: [action] })),
      { actions: ["revoke", "list"] }, { path: COURIER_PREFIX }, { space: "applications" }
    ]) {
      const bad = withPermissions([...permissions, { ...revoke, ...change }]);
      expect(() => assertCourierPermissions(bad)).toThrow(CourierManifestError);
    }
  });

  // Each of these must be refused by the second check, which states "put only under two prefixes".
  const refused: [string, Permission[]][] = [
    ["a put under me/", [...base(), kv(`${COURIER_PREFIX}me/`, ["put"])]],
    ["a put on the whole courier prefix", [kv(COURIER_PREFIX, ["get", "list", "put"]), ...base().slice(1)]],
    ["a put on me/approvals without the trailing slash", [...base().slice(0, 1), kv(APPROVALS_PREFIX.slice(0, -1), ["put"]), base()[2]!, base()[3]!]],
    ["a put under me/approvals/../x", [...base(), kv(`${APPROVALS_PREFIX}../x`, ["put"])]],
    ["a put on to/ (a peer's mailbox files)", [...base(), kv(`${COURIER_PREFIX}to/`, ["put"])]],
    ["a put on me/requests/", [...base(), kv(`${COURIER_PREFIX}me/requests/`, ["put"])]],
    ["a del on approvals", [...base().slice(0, 1), kv(APPROVALS_PREFIX, ["put", "del"]), base()[2]!, base()[3]!]],
    ["a del on the courier prefix", [kv(COURIER_PREFIX, ["get", "list", "del"]), ...base().slice(1)]],
    ["metadata on the courier prefix", [kv(COURIER_PREFIX, ["get", "list", "metadata"]), ...base().slice(1)]],
    ["a delegation ability", [...base(), { service: "tinycloud.delegation", space: COURIER_SPACE, path: COURIER_PREFIX, actions: ["delegate"], skipPrefix: true }]],
    ["a wildcard action", [...base(), kv(COURIER_PREFIX, ["*"])]],
    ["another space", [...base(), kv(COURIER_PREFIX, ["get"], "applications")]],
    ["the vault", [...base(), { service: "tinycloud.vault", space: COURIER_SPACE, path: COURIER_PREFIX, actions: ["get"], skipPrefix: true }]],
    ["a read of the whole space", [...base(), kv("", ["get", "list"])]],
    ["a missing approvals grant", [base()[0]!, base()[2]!, base()[3]!]],
    ["a missing orders grant", [base()[0]!, base()[1]!, base()[3]!]],
    ["a missing read", [base()[1]!, base()[2]!, base()[3]!]],
    ["a missing channels devices grant", base().slice(0, 3)],
    ["a put on the whole channels root", [...base(), kv("xyz.tinycloud.channels/", ["get", "list", "put"])]],
    ["a read of another channels path", [...base(), kv("xyz.tinycloud.channels/rooms/", ["get"])]],
    ["a del on the channels devices", [...base().slice(0, 3), kv(CHANNELS_DEVICES_PREFIX, ["get", "list", "put", "del"])]],
    ["the devices prefix without the trailing slash", [...base().slice(0, 3), kv(CHANNELS_DEVICES_PREFIX.slice(0, -1), ["get", "list", "put"])]],
    ["the channels devices in another space", [...base(), kv(CHANNELS_DEVICES_PREFIX, ["get", "list", "put"], "applications")]],
  ];
  for (const [name, permissions] of refused) {
    it(`refuses ${name}`, () => {
      expect(() => assertCourierPermissions(withPermissions(permissions))).toThrow(CourierManifestError);
    });
  }

  it("refuses the public space and a secrets grant", () => {
    expect(() => assertCourierPermissions({ ...courierManifest(), includePublicSpace: true })).toThrow(CourierManifestError);
    expect(() => assertCourierPermissions({ ...courierManifest(), secrets: { TOKEN: ["read"] } } as unknown as Manifest)).toThrow(CourierManifestError);
  });

  it("is also refused by the shared helper's scope for a broader manifest (belt and braces)", () => {
    const broad = withPermissions([...base(), kv("other/", ["get"])]);
    expect(() => assertManifestInScope(broad, COURIER_MANIFEST_SCOPE, "0x0000000000000000000000000000000000000001")).toThrow(ManifestRejectedError);
  });

  it("keeps the two write prefixes distinct from the read prefix", () => {
    expect(APPROVALS_PREFIX).toBe("xyz.tinycloud.courier/me/approvals/");
    expect(ORDERS_PREFIX).toBe("xyz.tinycloud.courier/me/orders/");
  });

  it("gives Channels exactly get, list and put on the devices prefix of the agents space", () => {
    expect(CHANNELS_DEVICES_PREFIX).toBe("xyz.tinycloud.channels/devices/");
    expect(base()[3]).toEqual(kv("xyz.tinycloud.channels/devices/", ["get", "list", "put"]));
    expect(base()).toHaveLength(7);
  });
});

describe("the Channels tab's kv", () => {
  const backing = () => {
    const calls: unknown[][] = [];
    const kvMock = {
      get: async (...args: unknown[]) => { calls.push(["get", ...args]); return { ok: true }; },
      list: async (...args: unknown[]) => { calls.push(["list", ...args]); return { ok: true }; },
      put: async (...args: unknown[]) => { calls.push(["put", ...args]); return { ok: true }; },
    };
    return { calls, scoped: scopeChannelsKv(kvMock) };
  };
  const DEVICE = `${CHANNELS_DEVICES_PREFIX}did:key:z6Mkowner/record`;

  it("passes get, put and list under the devices prefix through with absolute keys", async () => {
    const { calls, scoped } = backing();
    await scoped.get(DEVICE);
    await scoped.put(DEVICE, "sealed", { contentType: "application/json" });
    await scoped.list({ prefix: CHANNELS_DEVICES_PREFIX });
    await scoped.list({ prefix: "", path: CHANNELS_DEVICES_PREFIX });
    expect(calls).toEqual([
      ["get", DEVICE, { prefix: "" }],
      ["put", DEVICE, "sealed", { contentType: "application/json", prefix: "" }],
      ["list", { prefix: CHANNELS_DEVICES_PREFIX }],
      ["list", { prefix: CHANNELS_DEVICES_PREFIX }],
    ]);
  });

  const refusedCalls: [string, (kv: ReturnType<typeof scopeChannelsKv>) => Promise<unknown>][] = [
    ["a get on the courier mailbox", (scoped) => scoped.get(`${COURIER_PREFIX}me/orders/peer.md`)],
    ["a put on an approval", (scoped) => scoped.put(`${APPROVALS_PREFIX}x.json`, "{}")],
    ["a put on the channels root", (scoped) => scoped.put("xyz.tinycloud.channels/rooms/x", "{}")],
    ["a put on the devices prefix itself", (scoped) => scoped.put(CHANNELS_DEVICES_PREFIX, "{}")],
    ["a key that climbs out with ..", (scoped) => scoped.put(`${CHANNELS_DEVICES_PREFIX}../rooms/x`, "{}")],
    ["an empty segment", (scoped) => scoped.get(`${CHANNELS_DEVICES_PREFIX}a//b`)],
    ["a relative key under a caller prefix", (scoped) => scoped.get("x", { prefix: CHANNELS_DEVICES_PREFIX })],
    ["a path option on get", (scoped) => scoped.get(DEVICE, { path: "x" })],
    ["a list of the whole space", (scoped) => scoped.list()],
    ["a list of the channels root", (scoped) => scoped.list({ prefix: "xyz.tinycloud.channels/" })],
    ["a list that climbs out with ..", (scoped) => scoped.list({ prefix: `${CHANNELS_DEVICES_PREFIX}../` })],
    ["a non-string key", (scoped) => scoped.get(42 as unknown as string)],
  ];
  for (const [name, call] of refusedCalls) {
    it(`refuses ${name} before it reaches the node`, async () => {
      const { calls, scoped } = backing();
      await expect(call(scoped)).rejects.toBeInstanceOf(ChannelsScopeError);
      expect(calls).toEqual([]);
    });
  }

  it("has no del", () => {
    expect(Object.keys(backing().scoped).sort()).toEqual(["get", "list", "put"]);
  });
});

describe("Channels owner access paths", () => {
  it("requests get+list+put+sync on streams/ and get+put on the exact authority key, nothing wider", async () => {
    const { CHANNELS_STREAMS_PREFIX, CHANNELS_AUTHORITY_KEY } = await import("../src/courier/scope.ts");
    expect(CHANNELS_STREAMS_PREFIX).toBe("xyz.tinycloud.channels/streams/");
    expect(CHANNELS_AUTHORITY_KEY).toBe("xyz.tinycloud.channels/authority/owner");
    expect(base()).toContainEqual(kv(CHANNELS_STREAMS_PREFIX, ["get", "list", "put", "sync"]));
    expect(base()).toContainEqual(kv(CHANNELS_AUTHORITY_KEY, ["get", "put"]));
    const without = (path: string) => base().filter((p) => p.path !== path);
    expect(() => assertCourierPermissions(withPermissions(without(CHANNELS_STREAMS_PREFIX)))).toThrow(CourierManifestError);
    expect(() => assertCourierPermissions(withPermissions([...without(CHANNELS_STREAMS_PREFIX), kv(CHANNELS_STREAMS_PREFIX, ["get", "list", "put"])]))).toThrow(CourierManifestError);
    expect(() => assertCourierPermissions(withPermissions([...without(CHANNELS_AUTHORITY_KEY), kv(CHANNELS_AUTHORITY_KEY, ["get", "put", "list"])]))).toThrow(CourierManifestError);
    expect(() => assertCourierPermissions(withPermissions([...without(CHANNELS_AUTHORITY_KEY), kv("xyz.tinycloud.channels/authority/", ["get", "put"])]))).toThrow(CourierManifestError);
    expect(() => assertCourierPermissions(withPermissions([...base(), kv(CHANNELS_STREAMS_PREFIX, ["del"])]))).toThrow(CourierManifestError);
  });

  it("allows sync on the streams prefix alone, in both the courier allow-list and the shared ceiling", async () => {
    const { CHANNELS_AUTHORITY_KEY } = await import("../src/courier/scope.ts");
    const addr = "0x0000000000000000000000000000000000000001";
    for (const [name, extra] of [
      ["devices", kv(CHANNELS_DEVICES_PREFIX, ["sync"])],
      ["the courier mailbox", kv(COURIER_PREFIX, ["sync"])],
      ["approvals", kv(APPROVALS_PREFIX, ["sync"])],
      ["the authority key", kv(CHANNELS_AUTHORITY_KEY, ["sync"])],
    ] as const) {
      const manifest = withPermissions([...base(), extra]);
      expect(() => assertCourierPermissions(manifest), name).toThrow(CourierManifestError);
      expect(() => assertManifestInScope(manifest, COURIER_MANIFEST_SCOPE, addr), name).toThrow(ManifestRejectedError);
    }
    // A put outside the declared write prefixes is refused by the shared ceiling too.
    expect(() => assertManifestInScope(withPermissions([...base(), kv(COURIER_PREFIX, ["put"])]), COURIER_MANIFEST_SCOPE, addr)).toThrow(ManifestRejectedError);
  });

  it("scoped kv allows streams and the authority key, and refuses listing or escaping them", async () => {
    const { CHANNELS_STREAMS_PREFIX, CHANNELS_AUTHORITY_KEY } = await import("../src/courier/scope.ts");
    const calls: unknown[][] = [];
    const scoped = scopeChannelsKv({
      get: async (...a: unknown[]) => { calls.push(["get", ...a]); },
      list: async (...a: unknown[]) => { calls.push(["list", ...a]); },
      put: async (...a: unknown[]) => { calls.push(["put", ...a]); },
    });
    await scoped.put(`${CHANNELS_STREAMS_PREFIX}c1/1/s/1`, "x");
    await scoped.list({ prefix: `${CHANNELS_STREAMS_PREFIX}c1/` });
    await scoped.get(CHANNELS_AUTHORITY_KEY);
    await scoped.put(CHANNELS_AUTHORITY_KEY, "did:pkh:eip155:1:0xabc");
    expect(calls).toHaveLength(4);
    expect(scoped.changes).toBeUndefined();
    for (const bad of [
      () => scoped.list({ prefix: CHANNELS_AUTHORITY_KEY }),
      () => scoped.get(`${CHANNELS_AUTHORITY_KEY}/x`),
      () => scoped.put("xyz.tinycloud.channels/authority/other", "x"),
      () => scoped.put(`${CHANNELS_STREAMS_PREFIX}../authority/owner`, "x"),
      () => scoped.put(CHANNELS_STREAMS_PREFIX, "x"),
    ]) await expect(bad()).rejects.toBeInstanceOf(ChannelsScopeError);
    expect(calls).toHaveLength(4);
  });

  it("exposes the SDK change feed on streams only, with space-relative prefixes and no extra options", async () => {
    const { CHANNELS_STREAMS_PREFIX, CHANNELS_AUTHORITY_KEY } = await import("../src/courier/scope.ts");
    const calls: unknown[] = [];
    const sdkKv = {
      get: async () => undefined, list: async () => undefined, put: async () => undefined,
      changes(this: unknown, options: unknown) { calls.push([this === sdkKv, options]); return Promise.resolve({ ok: true, data: { changes: [], more: false, cursor: "k" } }); },
    };
    const scoped = scopeChannelsKv(sdkKv);
    expect(typeof scoped.changes).toBe("function");
    await expect(scoped.changes!({ prefix: `${CHANNELS_STREAMS_PREFIX}c1/`, cursor: "k0", limit: 100, timeout: 8000 })).resolves.toEqual({ ok: true, data: { changes: [], more: false, cursor: "k" } });
    await scoped.changes!({ prefix: CHANNELS_STREAMS_PREFIX });
    expect(calls).toEqual([
      [true, { prefix: `${CHANNELS_STREAMS_PREFIX}c1/`, cursor: "k0", limit: 100, timeout: 8000 }],
      [true, { prefix: CHANNELS_STREAMS_PREFIX }],
    ]);
    for (const options of [
      { prefix: CHANNELS_DEVICES_PREFIX },
      { prefix: CHANNELS_AUTHORITY_KEY },
      { prefix: "xyz.tinycloud.channels/" },
      { prefix: "" },
      { prefix: `${CHANNELS_STREAMS_PREFIX}../devices/` },
      { prefix: `${CHANNELS_STREAMS_PREFIX}c1//` },
      { prefix: "xyz.tinycloud.channels/streams" },
      { prefix: `${CHANNELS_STREAMS_PREFIX}c1/`, retentionGrant: "g" },
      { prefix: `${CHANNELS_STREAMS_PREFIX}c1/`, cursor: 7 },
    ]) await expect(scoped.changes!(options as never)).rejects.toBeInstanceOf(ChannelsScopeError);
    await expect(scoped.changes!(undefined as never)).rejects.toBeInstanceOf(ChannelsScopeError);
    expect(calls).toHaveLength(2);
  });
});

describe("delegation guard", () => {
  const SPACE = "tinycloud:pkh:eip155:1:0x00000000000000000000000000000000000000aa:agents";
  const SESSION = `did:key:z6Mk${"s".repeat(44)}`;
  const AGENT = `did:key:z6Mk${"a".repeat(44)}`;
  const OPTIONS = { expiry: 7 * 86_400_000, disableSubDelegation: true, requireActivation: true };
  const S = "xyz.tinycloud.channels/streams/";
  // Exactly courier-channels' channelPermissions(channel, agent, spaceId).
  const grant = (channel = "c1", agent = AGENT, space = SPACE) => [
    { service: "tinycloud.kv", space, path: `${S}${channel}/`, actions: ["get", "list", "sync"] },
    { service: "tinycloud.kv", space, path: `${S}${channel}/${agent}/`, actions: ["put"] },
  ];
  const setup = async () => {
    const { scopeDelegation } = await import("../src/courier/scope.ts");
    const calls: unknown[][] = [];
    const guarded = scopeDelegation({
      delegateTo: async (...a: unknown[]) => { calls.push(["delegateTo", ...a]); return { delegation: { cid: "c" }, prompted: false }; },
      revokeDelegation: async (...a: unknown[]) => { calls.push(["revoke", ...a]); return { ok: true, data: { revoked: true, cid: a[0] } }; },
      getDelegationStatus: async (...a: unknown[]) => { calls.push(["status", ...a]); return { ok: true, data: { cid: a[0], status: "active" } }; },
    }, SPACE);
    return { calls, guarded };
  };

  it.each([2, 3])("stops a delegation when routing changes at node check %i", async (at) => {
    const { routedDelegateTo, ChannelsNodeMovedError } = await import("../src/courier/session.ts");
    const origin = "https://sovereign.example";
    let checks = 0, journaled = 0;
    const issue = routedDelegateTo(async (_did, _permissions, options) => {
      const delegation = { cid: "bafyexample1234" };
      await (options!.onPrepared as (d: unknown) => Promise<void>)(delegation);
      return { delegation, prompted: false };
    }, async () => ({ origin: ++checks === at ? "https://different.example" : origin }), origin);
    await expect(issue(SESSION, [], { onPrepared: async () => { journaled++; } }))
      .rejects.toBeInstanceOf(ChannelsNodeMovedError);
    expect(checks).toBe(at);
    expect(journaled).toBe(at === 2 ? 0 : 1);
  });

  it("issues, journals, checks and revokes through the same owner + KV boundaries the app uses", async () => {
    const { ownerAccess } = await import("@tinycloud/courier-channels");
    const { channelsOwnerOf } = await import("../src/courier/session.ts");
    const { scopeChannelsKv } = await import("../src/courier/scope.ts");
    const address = SPACE.split(":")[4]!;
    const cid = "bafyexample1234";
    const NODE = "https://node.tinycloud.xyz";
    let activated = false, journaled = false;
    const delegations = {
      async revokeIssued(id: string) { activated=false; return {ok:true,data:{cid:id,revoked:true}}; },
    };
    const owner = channelsOwnerOf(address, 1, SPACE, {
      sessionDid: SESSION,
      async delegateTo(did, permissions, options) {
        expect(permissions.map(({path}) => path)).toEqual(grant().map(p => p.path));
        const delegation = {cid, spaceId:SPACE, expiry:new Date(Date.now()+Number(options!.expiry)), ownerAddress:address,
          chainId:1, delegateDID:did, disableSubDelegation:true, resources:permissions, delegationHeader:{Authorization:`h.${Buffer.from(JSON.stringify({iss:SESSION})).toString("base64url")}.s`}, host:NODE};
        await (options!.onPrepared as (d:unknown)=>Promise<void>)(delegation);
        expect(journaled).toBe(true);
        activated = true;
        return {delegation, prompted:false};
      },
      async getDelegationStatus(id) {
        return {ok:true,data:{cid:id,status:activated?"active":"revoked",active:activated,expired:false,revoked:!activated,exists:true}};
      },
      revokeDelegation: (id) => delegations.revokeIssued(id),
    },address,NODE);
    expect(owner.host).toBe(NODE);
    let value:unknown;
    const kv = scopeChannelsKv({
      async get(){return value===undefined?{ok:false,error:{code:"KV_NOT_FOUND"}}:{ok:true,data:{data:value}};},
      async put(_,v){value=v;return {ok:true};},async list(){return {ok:true,data:{keys:[]}};},
    });
    const port=ownerAccess(owner.client,kv,owner.account,owner.spaceId,owner.host);
    await port.bind(SESSION);
    expect(await port.authority()).toBe(SESSION);
    const ticket=await port.issue("c1",AGENT,SESSION,async t=>{journaled=t.cid===cid;});
    expect(activated).toBe(true);
    await port.revoke(ticket);
    expect(activated).toBe(false);
    // S3: the same grant, checked against another expected node origin, is refused before it is journaled or activated.
    journaled = false;
    const elsewhere=ownerAccess(owner.client,kv,owner.account,owner.spaceId,"https://other.node.example");
    await expect(elsewhere.issue("c1",AGENT,SESSION,async t=>{journaled=t.cid===cid;})).rejects.toMatchObject({code:"forbidden"});
    expect(journaled).toBe(false);
  });

  it("passes exactly the one-channel channelPermissions pair with the SDK's terminal, activated options", async () => {
    const { calls, guarded } = await setup();
    await guarded.delegateTo(SESSION, grant(), OPTIONS);
    await guarded.delegateTo(SESSION, [...grant()].reverse(), { ...OPTIONS, expiry: 60_000 });
    await guarded.revokeDelegation("bafycid1234");
    await guarded.getDelegationStatus("bafycid1234");
    const sent = grant().map((e) => ({ ...e, skipPrefix: true }));
    expect(calls).toEqual([
      ["delegateTo", SESSION, sent, OPTIONS],
      ["delegateTo", SESSION, [...sent].reverse(), { ...OPTIONS, expiry: 60_000 }],
      ["revoke", "bafycid1234"],
      ["status", "bafycid1234"],
    ]);
  });

  it("preserves the pre-activation journal callback and refuses malformed callbacks", async () => {
    const {calls, guarded} = await setup();
    const onPrepared = async () => {};
    await guarded.delegateTo(SESSION, grant(), { ...OPTIONS, onPrepared });
    expect(calls[0]?.[3]).toEqual({ ...OPTIONS, onPrepared });
    await expect(guarded.delegateTo(SESSION, grant(), { ...OPTIONS, onPrepared: true })).rejects.toBeInstanceOf(ChannelsScopeError);
  });

  const read = (path: string, actions = ["get", "list", "sync"], space = SPACE) => ({ service: "tinycloud.kv", space, path, actions });
  const write = (path: string, space = SPACE) => ({ service: "tinycloud.kv", space, path, actions: ["put"] });
  type Args = [string, unknown, unknown];
  const refused: [string, () => Args][] = [
    ["the whole streams prefix", () => [SESSION, [read(S), write(`${S}${AGENT}/`)], OPTIONS]],
    ["devices", () => [SESSION, [read("xyz.tinycloud.channels/devices/c1/"), write(`xyz.tinycloud.channels/devices/c1/${AGENT}/`)], OPTIONS]],
    ["the authority key", () => [SESSION, [read("xyz.tinycloud.channels/authority/owner"), write(`${S}c1/${AGENT}/`)], OPTIONS]],
    ["another space", () => [SESSION, grant("c1", AGENT, "agents"), OPTIONS]],
    ["a put on the whole channel", () => [SESSION, [read(`${S}c1/`), write(`${S}c1/`)], OPTIONS]],
    ["a put in another channel", () => [SESSION, [read(`${S}c1/`), write(`${S}c2/${AGENT}/`)], OPTIONS]],
    ["a put for a non-device subject", () => [SESSION, [read(`${S}c1/`), write(`${S}c1/x/`)], OPTIONS]],
    ["a put on a nested agent path", () => [SESSION, [read(`${S}c1/`), write(`${S}c1/${AGENT}/1/`)], OPTIONS]],
    ["read without sync", () => [SESSION, [read(`${S}c1/`, ["get", "list"]), write(`${S}c1/${AGENT}/`)], OPTIONS]],
    ["read with put", () => [SESSION, [read(`${S}c1/`, ["get", "list", "sync", "put"]), write(`${S}c1/${AGENT}/`)], OPTIONS]],
    ["a del", () => [SESSION, [read(`${S}c1/`, ["get", "list", "del"]), write(`${S}c1/${AGENT}/`)], OPTIONS]],
    ["a wildcard", () => [SESSION, [read(`${S}c1/`, ["*"]), write(`${S}c1/${AGENT}/`)], OPTIONS]],
    ["another service's ability", () => [SESSION, [read(`${S}c1/`, ["get", "list", "tinycloud.vault/sync"]), write(`${S}c1/${AGENT}/`)], OPTIONS]],
    ["an escape", () => [SESSION, [read(`${S}../authority/`), write(`${S}../authority/${AGENT}/`)], OPTIONS]],
    ["only the read half", () => [SESSION, [read(`${S}c1/`)], OPTIONS]],
    ["a third entry", () => [SESSION, [...grant(), write(`${S}c1/${AGENT}/`)], OPTIONS]],
    ["no entries", () => [SESSION, [], OPTIONS]],
    ["caveats", () => [SESSION, [{ ...grant()[0], caveats: [] }, grant()[1]], OPTIONS]],
    ["a non-Ed25519 session", () => ["did:pkh:eip155:1:0x00000000000000000000000000000000000000aa", grant(), OPTIONS]],
    ["a bad DID", () => ["not-a-did", grant(), OPTIONS]],
    ["no options", () => [SESSION, grant(), undefined]],
    ["a wallet-signed escalation", () => [SESSION, grant(), { ...OPTIONS, forceWalletSign: true }]],
    ["a re-delegable grant", () => [SESSION, grant(), { ...OPTIONS, disableSubDelegation: false }]],
    ["no activation check", () => [SESSION, grant(), { expiry: OPTIONS.expiry, disableSubDelegation: true }]],
    ["an expiry over seven days", () => [SESSION, grant(), { ...OPTIONS, expiry: OPTIONS.expiry + 1 }]],
    ["a string expiry", () => [SESSION, grant(), { ...OPTIONS, expiry: "7d" }]],
    ["a deferred start", () => [SESSION, grant(), { ...OPTIONS, notBefore: new Date() }]],
  ];
  for (const [name, args] of refused) {
    it(`refuses ${name}`, async () => {
      const { calls, guarded } = await setup();
      const [did, permissions, options] = args();
      await expect(guarded.delegateTo(did, permissions as never, options as never)).rejects.toBeInstanceOf(ChannelsScopeError);
      expect(calls).toEqual([]);
    });
  }

  it("refuses malformed CIDs for revoke and status", async () => {
    const { calls, guarded } = await setup();
    for (const cid of ["", "bafy/../x", "short", 7 as never]) {
      await expect(guarded.revokeDelegation(cid)).rejects.toBeInstanceOf(ChannelsScopeError);
      await expect(guarded.getDelegationStatus(cid)).rejects.toBeInstanceOf(ChannelsScopeError);
    }
    expect(calls).toEqual([]);
  });
});

describe("channels owner identity", () => {
  const client = {
    sessionDid: `did:key:z6Mk${"s".repeat(44)}`,
    delegateTo: async () => undefined,
    revokeDelegation: async () => undefined,
    getDelegationStatus: async (cid: string) => ({ ok: true, data: { cid } }),
  };
  const addr = "0x00000000000000000000000000000000000000AA";
  const space = `tinycloud:pkh:eip155:1:${addr.toLowerCase()}:agents`;
  const NODE = "https://node.tinycloud.xyz";

  it("derives the lower case account from the verified session and checks the agents space", async () => {
    const { channelsOwnerOf } = await import("../src/courier/session.ts");
    const owner = channelsOwnerOf(addr, 1, space, client, addr.toLowerCase(), NODE);
    expect(owner.account).toBe("did:pkh:eip155:1:0x00000000000000000000000000000000000000aa");
    expect(owner.client.address).toBe("0x00000000000000000000000000000000000000aa");
    expect(owner.host).toBe(NODE);
    expect(Object.keys(owner).sort()).toEqual(["account", "client", "host", "spaceId"]);
    expect(Object.keys(owner.client).sort()).toEqual(["address", "delegateTo", "getDelegationStatus", "revokeDelegation", "sessionDid"]);
    await expect(owner.client.getDelegationStatus("bafycid1234")).resolves.toEqual({ ok: true, data: { cid: "bafycid1234" } });
    expect(() => channelsOwnerOf(addr, undefined, space, client, addr, NODE)).toThrow();
    expect(() => channelsOwnerOf(addr, 1, `tinycloud:pkh:eip155:1:0x00000000000000000000000000000000000000bb:agents`, client, addr, NODE)).toThrow();
    expect(() => channelsOwnerOf(addr, 1, `tinycloud:pkh:eip155:1:${addr.toLowerCase()}:applications`, client, addr, NODE)).toThrow();
  });

  it("refuses an SDK client signed in as another address, or none", async () => {
    const { channelsOwnerOf } = await import("../src/courier/session.ts");
    expect(() => channelsOwnerOf(addr, 1, space, client, undefined, NODE)).toThrow("courier-owner-client-mismatch");
    expect(() => channelsOwnerOf(addr, 1, space, client, "0x00000000000000000000000000000000000000bb", NODE)).toThrow("courier-owner-client-mismatch");
  });

  it("S3: requires the expected node origin, canonical and https (loopback http only)", async () => {
    const { channelsOwnerOf } = await import("../src/courier/session.ts");
    const { channelsNodeOrigin, ChannelsNodeOriginError } = await import("../src/courier/scope.ts");
    expect(channelsOwnerOf(addr, 1, space, client, addr, "http://127.0.0.1:8787").host).toBe("http://127.0.0.1:8787");
    expect(channelsOwnerOf(addr, 1, space, client, addr, "http://localhost:5173").host).toBe("http://localhost:5173");
    for (const bad of [undefined, "", "https://invalid.", "http://node.tinycloud.xyz", "https://node.tinycloud.xyz/", "https://node.tinycloud.xyz/x", "https://u:p@node.tinycloud.xyz", "https://node.tinycloud.xyz?x", "ftp://node.tinycloud.xyz", "node.tinycloud.xyz"]) {
      expect(() => channelsOwnerOf(addr, 1, space, client, addr, bad as never), String(bad)).toThrow("courier-owner-host-invalid");
      expect(() => channelsNodeOrigin(bad), String(bad)).toThrow(ChannelsNodeOriginError);
    }
    expect(channelsNodeOrigin("https://tee.node.tinycloud.xyz:8443")).toBe("https://tee.node.tinycloud.xyz:8443");
  });

  it("openChannels refuses an owner without a valid expected node origin before opening the vault", async () => {
    const { openChannels } = await import("../src/courier/channels-client.ts");
    const { scopeChannelsKv } = await import("../src/courier/scope.ts");
    const { channelsOwnerOf } = await import("../src/courier/session.ts");
    const owner = channelsOwnerOf(addr, 1, space, client, addr, NODE);
    const kv = scopeChannelsKv({ get: async () => ({ ok: true }), put: async () => ({ ok: true }), list: async () => ({ ok: true }) });
    await expect(openChannels({ address: addr, channels: kv, owner: { ...owner, host: "https://invalid." } })).rejects.toThrow("channels-node-origin-invalid");
    await expect(openChannels({ address: addr, channels: kv, owner: { ...owner, host: undefined as never } })).rejects.toThrow("channels-node-origin-invalid");
  });

  it("namespaces the browser vault by account and agents space (v3)", async () => {
    const { channelsVaultNamespace } = await import("../src/courier/channels-client.ts");
    const account = "did:pkh:eip155:1:0x00000000000000000000000000000000000000aa";
    expect(channelsVaultNamespace(account, space)).toBe(`v3/${account}/${space}`);
    expect(channelsVaultNamespace(account, space)).not.toBe(channelsVaultNamespace("did:pkh:eip155:10:0x00000000000000000000000000000000000000aa", space.replace(":1:", ":10:")));
    expect(() => channelsVaultNamespace(account, space.replace(":agents", ":applications"))).toThrow();
    expect(() => channelsVaultNamespace(account, space.replace("aa:agents", "bb:agents"))).toThrow();
    expect(() => channelsVaultNamespace(account.toUpperCase(), space)).toThrow();
  });
});
