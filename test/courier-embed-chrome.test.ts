import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { connectEmbedded } from "../src/courier/embedded.ts";

const ROOT = resolve(import.meta.dirname, "..");
const ONE = "https://tinycloud.one";
const CHROME = [".skip-link", ".site-shell", "footer.app-site-footer"];

function loadPage(): void {
  const html = readFileSync(resolve(ROOT, "courier/index.html"), "utf8");
  const page = new DOMParser().parseFromString(html, "text/html");
  // The page's real stylesheet for the courier route; the document keeps the page's own chrome markup.
  const style = document.createElement("style");
  style.textContent = readFileSync(resolve(ROOT, "src/courier/courier.css"), "utf8");
  document.head.replaceChildren(style);
  document.body.replaceChildren(...page.body.children);
  delete document.documentElement.dataset["embed"];
}

function windowOf(options: { referrer: string; framed: boolean; search?: string }): Window {
  const parent = { postMessage: () => undefined };
  const win = {
    parent,
    location: { search: options.search ?? "?embed=one", pathname: "/courier/", origin: "https://share.tinycloud.xyz" },
    document,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    open: () => null,
  };
  if (!options.framed) win.parent = win as never;
  Object.defineProperty(document, "referrer", { value: options.referrer, configurable: true });
  return win as unknown as Window;
}

const displayOf = (selector: string): string => getComputedStyle(document.querySelector(selector)!).display;

beforeEach(loadPage);
afterEach(() => { Reflect.deleteProperty(document, "referrer"); });

describe("Share's site chrome on /courier", () => {
  it("stays on the standalone page", () => {
    expect(connectEmbedded(windowOf({ referrer: "", framed: false }))).toBeNull();
    for (const selector of CHROME) expect(document.querySelector(selector), selector).not.toBeNull();
    for (const selector of CHROME) expect(displayOf(selector), selector).not.toBe("none");
    expect(document.documentElement.dataset["embed"]).toBeUndefined();
  });

  it("is hidden inside One's frame", () => {
    expect(connectEmbedded(windowOf({ referrer: `${ONE}/`, framed: true }))).not.toBeNull();
    for (const selector of CHROME) expect(displayOf(selector), selector).toBe("none");
    // Courier's own page is untouched.
    expect(displayOf("#courier-root")).not.toBe("none");
  });

  it("stays when a frame's parent is not One, or ?embed=one is missing", () => {
    expect(connectEmbedded(windowOf({ referrer: "https://evil.example/", framed: true }))).toBeNull();
    expect(connectEmbedded(windowOf({ referrer: `${ONE}/`, framed: true, search: "" }))).toBeNull();
    for (const selector of CHROME) expect(displayOf(selector), selector).not.toBe("none");
  });
});
