/**
 * Waits until credentials.org lists, first, a signing key whose validity starts at `start` and has begun. Share takes the first.
 * `timeout` counts from `start`, or from now when that is later.
 */
const LIST = "https://witness.credentials.org/.well-known/opencredentials/issuer";

export async function issuerKeyStarted(start, { timeout, every = 10_000, fetchFn = fetch, now = Date.now } = {}) {
  const startsAt = Date.parse(start);
  if (!Number.isFinite(startsAt)) throw new Error("the key start is not a date");
  const deadline = Math.max(now(), startsAt) + timeout;
  for (;;) {
    const keys = now() >= startsAt
      ? await fetchFn(LIST, { cache: "no-store", signal: AbortSignal.timeout(10_000) }).then((response) => response.json()).then((list) => list.keys, () => undefined)
      : undefined;
    if (Array.isArray(keys) && Date.parse(keys[0]?.validFrom) === startsAt) return { listed: keys.length, seenAt: new Date(now()).toISOString() };
    if (now() >= deadline) throw new Error("credentials.org did not list the expected signing key in time");
    await new Promise((resolve) => setTimeout(resolve, every));
  }
}
