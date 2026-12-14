// Fetch just the Channels source at one SDK commit. npm ci supplies the linked
// package's dependencies from our lockfile, including its own Node SDK version.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const revision = "c92356cb90d23382732c9e497fbc9d7bdac90743";
const root = fileURLToPath(new URL("../.courier-channels/", import.meta.url));
mkdirSync(root, { recursive: true });
const checkout = mkdtempSync(join(root, "build-"));
const git = (...args) => execFileSync("git", args, { cwd: checkout, stdio: "inherit" });
try {
  git("init", "--quiet");
  git("fetch", "--quiet", "--no-tags", "--depth=1", "https://github.com/TinyCloudLabs/js-sdk.git", revision);
  const pkg = "packages/courier-channels";
  git("checkout", revision, "--", pkg + "/src", pkg + "/tsconfig.json", pkg + "/package.json");
  const source = join(checkout, pkg);
  execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", source], { stdio: "inherit" });
  copyFileSync(join(source, "package.json"), join(root, "package.json"));
  const dist = join(root, "dist");
  rmSync(dist, { recursive: true, force: true });
  renameSync(join(source, "dist"), dist);
} finally {
  rmSync(checkout, { recursive: true, force: true });
}
