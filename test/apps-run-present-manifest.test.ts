import { describe, expect, it, vi } from "vitest";
import { catalog } from "../src/apps/catalog.ts";
import { installRecordPlan } from "../src/apps/run.ts";
import { createRunPorts } from "../src/apps/run-session.ts";

const calls: Array<Record<string, unknown>> = [];

vi.mock("../src/email-share/config.js", () => ({ loadSharePublicConfig: async () => ({ shareOrigin: "https://share.example" }) }));
vi.mock("../src/share/openkey-session.js", () => ({
  takeWalletApprovalFailure: () => undefined,
  signInWithManifest: async (options: Record<string, unknown>) => {
    calls.push(options);
    throw new Error("stop-after-sign-in-options");
  },
}));

describe("the Share runner presents the app's manifest to OpenKey's sign-in review (TC-3506)", () => {
  it("asks the shared sign-in to carry the plan's manifest to OpenKey", async () => {
    const entry = catalog.apps.find((candidate) => candidate.app_id === "xyz.tinycloud.sample.healthlog")!;
    const plan = installRecordPlan(entry);
    await expect(createRunPorts().signIn(entry, plan, { approval: () => undefined })).rejects.toMatchObject({ name: "RunError" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!["presentManifest"]).toBe(true);
    expect(calls[0]!["manifest"]).toBe(plan.manifest);
  });
});
