import { afterEach, describe, expect, test, vi } from "vitest";

import { httpApi } from "./api.ts";

afterEach(() => vi.unstubAllGlobals());

function serverAnswers(status: number, body: unknown) {
  const calls: { path: string; init?: RequestInit }[] = [];
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    calls.push(init ? { path, init } : { path });
    return new Response(JSON.stringify(body), { status });
  });
  return calls;
}

describe("what the page makes of the server's answers", () => {
  test("a refusal of the perk is told apart from a failure to check", async () => {
    serverAnswers(403, { withheld: "This wallet does not hold the collectible." });
    expect(await httpApi.claim({ owner: "o", nonce: "n", signature: "s" })).toEqual({
      ok: false,
      message: "This wallet does not hold the collectible.",
      withheld: true,
    });
    serverAnswers(502, { error: "The asset API did not answer. Try again in a moment." });
    expect(await httpApi.claim({ owner: "o", nonce: "n", signature: "s" })).toEqual({
      ok: false,
      message: "The asset API did not answer. Try again in a moment.",
    });
  });

  test("a claim is posted as JSON, and an address is escaped in a lookup", async () => {
    const calls = serverAnswers(200, { perk: "p" });
    await httpApi.claim({ owner: "o", nonce: "n", signature: "s" });
    expect(calls[0]).toMatchObject({ path: "/api/perk/claim", init: { method: "POST", body: '{"owner":"o","nonce":"n","signature":"s"}' } });
    await httpApi.lookup("a b&c");
    await httpApi.challenge("a b&c");
    expect(calls.slice(1).map((call) => call.path)).toEqual(["/api/lookup?owner=a%20b%26c", "/api/perk/challenge?owner=a%20b%26c"]);
  });

  test("a server that cannot be reached, or answers something that is not JSON, gives one sentence", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed");
    });
    expect(await httpApi.drop()).toEqual({ ok: false, message: "The server could not be reached." });
    vi.stubGlobal("fetch", async () => new Response("<html>bad gateway</html>", { status: 502 }));
    expect(await httpApi.drop()).toEqual({ ok: false, message: "The server could not be reached." });
  });
});
