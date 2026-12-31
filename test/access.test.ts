import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { beforeAll, expect, it, vi } from "vitest";
import worker from "../src/index";
import { BASE } from "./helpers";

const TEAM = "https://team.cloudflareaccess.com";
const secured = { ...env, ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: "this-app" } as Env;
let good: CryptoKeyPair;
let stranger: CryptoKeyPair;

beforeAll(async () => {
  good = (await generateKeyPair("RS256")) as CryptoKeyPair;
  stranger = (await generateKeyPair("RS256")) as CryptoKeyPair;
  const keys = [{ ...(await exportJWK(good.publicKey)), kid: "k1", alg: "RS256", use: "sig" }];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    expect(String(url)).toBe(`${TEAM}/cdn-cgi/access/certs`);
    return Response.json({ keys });
  });
});

const sign = (o: { email?: string; key?: CryptoKey; aud?: string; iss?: string; exp?: string } = {}) =>
  new SignJWT({ email: o.email ?? "me@example.com" }).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuedAt()
    .setIssuer(o.iss ?? TEAM).setAudience(o.aud ?? "this-app").setExpirationTime(o.exp ?? "5m").sign(o.key ?? good.privateKey);

const call = async (headers: Record<string, string>, method = "GET", path = "status", on = secured) => {
  const request = new Request<unknown, IncomingRequestCfProperties>(`${BASE}/admin/api/${path}`, { method, headers, body: method === "POST" ? '{"on":false}' : undefined });
  return (await worker.fetch(request, on, createExecutionContext())).status;
};

it("accepts a valid Access sign-in and nothing else", async () => {
  expect(await call({ "cf-access-jwt-assertion": await sign() })).toBe(200);
  expect(await call({})).toBe(403);
  expect(await call({ authorization: "Bearer test-admin" })).toBe(403);
  expect(await call({ "cf-access-jwt-assertion": "nonsense" })).toBe(403);
  expect(await call({ "cf-access-jwt-assertion": await sign({ aud: "another-app" }) })).toBe(403);
  expect(await call({ "cf-access-jwt-assertion": await sign({ iss: "https://evil.cloudflareaccess.com" }) })).toBe(403);
  expect(await call({ "cf-access-jwt-assertion": await sign({ exp: "-5m" }) })).toBe(403);
  expect(await call({ "cf-access-jwt-assertion": await sign({ key: stranger.privateKey }) })).toBe(403);
});

it("refuses changes sent from another site", async () => {
  const jwt = { "cf-access-jwt-assertion": await sign() };
  expect(await call({ ...jwt, origin: BASE }, "POST", "settings/read_only")).toBe(200);
  expect(await call({ ...jwt, origin: "https://evil.test" }, "POST", "settings/read_only")).toBe(403);
  expect(await call(jwt, "POST", "settings/read_only")).toBe(403);
});

it("records who made each decision, and nothing for a refused one", async () => {
  const on = async (email: string, origin = BASE) => call({ "cf-access-jwt-assertion": await sign({ email }), origin }, "POST", "settings/read_only");
  expect(await on("one@example.com")).toBe(200);
  expect(await on("two@example.com")).toBe(200);
  expect(await on("three@example.com", "https://evil.test")).toBe(403);
  const { results } = await env.DB.prepare("SELECT decided_by, action, target FROM decisions ORDER BY id DESC LIMIT 2").all();
  expect(results).toEqual([{ decided_by: "two@example.com", action: "turn off settings", target: "read_only" }, { decided_by: "one@example.com", action: "turn off settings", target: "read_only" }]);
});

it("stays locked if only half of the setup is done", async () => {
  const jwt = { "cf-access-jwt-assertion": await sign(), authorization: "Bearer test-admin" };
  expect(await call(jwt, "GET", "status", { ...secured, ACCESS_AUD: "" } as Env)).toBe(403);
  expect(await call(jwt, "GET", "status", { ...secured, ACCESS_TEAM_DOMAIN: "" } as Env)).toBe(403);
});
