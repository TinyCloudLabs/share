// @vitest-environment node
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { afterAll, describe, expect, it } from "vitest";

/**
 * Share no longer hosts apps or split Courier, and the routes that stay still ship: the REAL build output has no app
 * or courier HTML/bundle, redirects `/courier*` to https://courier.tinycloud.xyz/, and serves the viewer, the share
 * form, and the landing page.
 */
const ROOT = resolve(import.meta.dirname, "..");
const run = promisify(execFile);
let out = "";

afterAll(() => { if (out !== "") rmSync(out, { recursive: true, force: true }); });

describe("the built site", () => {
  it("redirects /courier* to courier.tinycloud.xyz and serves /viewer, /share, and the landing page without /apps", async () => {
    out = mkdtempSync(join(tmpdir(), "share-no-apps-"));
    await run(process.execPath, ["node_modules/vite/bin/vite.js", "build", "--outDir", out, "--emptyOutDir"], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 });

    for (const page of ["viewer/index.html", "share/index.html", "index.html", "how-it-works.html"]) {
      expect(existsSync(join(out, page)), page).toBe(true);
    }
    expect(existsSync(join(out, "courier"))).toBe(false);
    expect(existsSync(join(out, "apps"))).toBe(false);
    const redirects = readFileSync(join(out, "_redirects"), "utf8");
    expect(redirects).toContain("/courier https://courier.tinycloud.xyz/ 301");
    expect(redirects).toContain("/courier/ https://courier.tinycloud.xyz/ 301");
    expect(redirects).toContain("/courier/* https://courier.tinycloud.xyz/:splat 301");
    expect(redirects).not.toContain("/courier /courier/ 200");
    expect(redirects).not.toMatch(/\/apps/);
    const landing = readFileSync(join(out, "index.html"), "utf8");
    expect(landing).toContain('href="https://courier.tinycloud.xyz"');
    expect(landing).not.toMatch(/href="\/(?:apps|courier)/);
  }, 180_000);
});
