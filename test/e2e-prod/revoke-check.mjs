// The last step of the production smokes: the sender unlocks "All shares", revokes the run's only share, and the
// link then opens nothing in a clean browser context. A run so leaves no open share behind.
import assert from "node:assert/strict";

/** Opens the library and presses Unlock; the caller approves in OpenKey until `libraryUnlocked` holds. */
export async function openLibrary(sender) {
  await sender.evaluate(() => { window.location.hash = "#/library"; });
  await sender.waitForSelector(".sender-history-locked:not([hidden]) button", { visible: true, timeout: 60_000 });
  await sender.click(".sender-history-locked button");
}

/** Runs in the page: the unlocked list offers Revoke. */
export const libraryUnlocked = () => document.querySelector(".sender-revoke:not([disabled])") !== null;

/** Confirms Revoke on the run's only share; the caller approves in OpenKey until `shareRevoked` holds. */
export async function startRevoke(sender) {
  assert.equal(await sender.evaluate(() => document.querySelectorAll(".sender-revoke").length), 1, "the new account's library does not hold exactly one share");
  await sender.click(".sender-revoke:not([disabled])");
  await sender.waitForSelector(".sender-confirm-dialog .sender-confirm-revoke", { timeout: 10_000 });
  await sender.click(".sender-confirm-dialog .sender-confirm-revoke");
}

/** Runs in the page: the library says the share is revoked and offers no Revoke any more. */
export const shareRevoked = () => (document.body.textContent ?? "").includes("Share revoked.") && document.querySelector(".sender-revoke") === null;

/**
 * Opens `link` in `page` (a clean context): an end screen must show, with no shared text and no code offered.
 * Resolves to `{ closedForNewReader, screen }`, the heading the reader sees; the wording is reported, not asserted.
 */
export async function assertClosed(page, link, { nonce }) {
  await page.goto(link, { waitUntil: "domcontentloaded", timeout: 90_000 });
  const title = await page.waitForFunction(() => {
    document.querySelector(".link-confirm-action")?.click();
    return document.querySelector(".recipient-unavailable h1, .recipient-shell-error h1, .viewer-state h1")?.textContent || undefined;
  }, { timeout: 120_000, polling: 500 }).then((handle) => handle.jsonValue());
  assert.equal(await page.$(".claim-request-code"), null, "a revoked share still offered a code");
  for (const frame of page.frames()) {
    assert(!(await frame.evaluate(() => document.body?.innerText ?? "").catch(() => "")).includes(nonce), "a revoked share still showed its text");
  }
  return { closedForNewReader: true, screen: title };
}
