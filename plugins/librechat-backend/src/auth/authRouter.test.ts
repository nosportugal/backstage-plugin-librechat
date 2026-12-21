import {ConfigReader} from "@backstage/config";
import express from "express";
import {once} from "node:events";
import {createServer} from "node:http";
import {createRouter} from "../router";
import {createAuthRouter} from "./authRouter";
import {readAuthConfig} from "./config";
import {createOidcUserResolver} from "./user";

const pluginPath = "/api/librechat";
const pluginBaseUrl = `https://preview.example.com${pluginPath}`;
const appOrigin = "https://portal.example.com";
const userEntityRef = "user:default/alice";
const sharedUserEntityRef = "user:default/admin";

interface Fixture {
  url: string;
  oidcClient: {exchangeCode: jest.Mock};
  tokenStore: {save: jest.Mock; get: jest.Mock; delete: jest.Mock};
  close(): Promise<void>;
}

async function setup(): Promise<Fixture> {
  const config = new ConfigReader({
    librechat: {
      baseUrl: "https://librechat.example.com",
      agentId: "agent_1",
      auth: {
        method: "oidc",
        oidc: {
          issuer: "https://login.example.com",
          clientId: "client-1",
          audience: "aud",
          scopes: ["openid"],
          excludedUserEntityRefs: [sharedUserEntityRef],
        },
      },
    },
  });
  const authConfig = readAuthConfig(config);
  if (authConfig.method !== "oidc") throw new Error("Expected OIDC configuration");
  const resolveOidcUser = createOidcUserResolver(
    {
      async credentials(req: express.Request) {
        return {
          principal: {
            userEntityRef: req.get("Authorization") === "Bearer persona"
              ? sharedUserEntityRef
              : userEntityRef,
          },
        };
      },
    } as never,
    authConfig.excludedUserEntityRefs,
  );
  const logger = {debug: jest.fn(), info: jest.fn(), warn: jest.fn()} as never;
  const tokenStore = {save: jest.fn(), get: jest.fn(), delete: jest.fn()};
  const oidcClient = {
    buildAuthorizationUrl: jest.fn(async (input: {state: string; redirectUri: string}) => {
      const params = new URLSearchParams({state: input.state, redirect_uri: input.redirectUri});
      return `https://login.example.com/authorize?${params}`;
    }),
    exchangeCode: jest.fn().mockResolvedValue({
      refreshToken: "fixture-refresh",
      accessToken: "fixture-access",
      expiresAt: 123456789,
      idTokenClaims: {email: "alice@example.com"},
    }),
  };
  const oidc = {
    oidcClient: oidcClient as never,
    tokenStore: tokenStore as never,
    resolveOidcUser,
  };
  const app = express();
  app.use(pluginPath, createAuthRouter({logger, ...oidc, pluginBaseUrl, appOrigin}));
  app.use(pluginPath, createRouter({logger, config, authConfig, oidc}));
  const server = createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test port");
  const url = `http://127.0.0.1:${address.port}${pluginPath}`;

  return {
    url,
    oidcClient,
    tokenStore,
    async close() {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

async function start(url: string) {
  const response = await fetch(`${url}/auth/start`, {
    headers: {Accept: "application/json", Authorization: "Bearer alice"},
  });
  expect(response.status).toBe(200);
  const authUrl = new URL((await response.json()).authorizationUrl);
  const cookie = response.headers.get("set-cookie");
  if (!cookie) throw new Error("Expected browser-binding cookie");
  return {authUrl, cookie};
}

describe("LibreChat OIDC routes", () => {
  let fixture: Fixture;

  beforeEach(async () => {
    fixture = await setup();
  });
  afterEach(async () => {
    await fixture.close();
  });

  it("only redeems a callback in the initiating browser, once", async () => {
    const {authUrl, cookie} = await start(fixture.url);
    expect(authUrl.searchParams.get("redirect_uri")).toBe(`${pluginBaseUrl}/auth/callback`);
    expect(cookie).toContain(`Path=${pluginPath}/auth/callback`);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Secure");

    const params = new URLSearchParams({code: "test-code", state: authUrl.searchParams.get("state")!});
    const callback = `${fixture.url}/auth/callback?${params}`;
    const [pair] = cookie.split(";");
    for (const wrongCookie of [undefined, `${pair.split("=")[0]}=not-this-browser`]) {
      const response = await fetch(callback, wrongCookie ? {headers: {Cookie: wrongCookie}} : {});
      expect(response.status).toBe(400);
    }
    expect(fixture.oidcClient.exchangeCode).not.toHaveBeenCalled();
    expect(fixture.tokenStore.save).not.toHaveBeenCalled();

    const options = {headers: {Cookie: pair}};
    const valid = await fetch(callback, options);
    expect(valid.status).toBe(200);
    expect(valid.headers.get("set-cookie")).toContain("Expires=Thu, 01 Jan 1970");
    expect(valid.headers.get("cache-control")).toBe("no-store");
    expect(await valid.text()).toContain("alice@example.com");
    expect(fixture.tokenStore.save).toHaveBeenCalledWith(expect.objectContaining({userEntityRef}));
    expect((await fetch(callback, options)).status).toBe(400);
    expect(fixture.oidcClient.exchangeCode).toHaveBeenCalledTimes(1);
  });

  it("renders a bound provider error without inline JS or unescaped HTML", async () => {
    const {authUrl, cookie} = await start(fixture.url);
    const params = new URLSearchParams({
      state: authUrl.searchParams.get("state")!,
      error: "access_denied",
      error_description: 'Denied "<provider>"',
    });
    const response = await fetch(`${fixture.url}/auth/callback?${params}`, {
      headers: {Cookie: cookie.split(";")[0]},
    });
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain(`data-app-origin="${appOrigin}"`);
    expect(html).toContain("Denied &quot;&lt;provider&gt;&quot;");
    expect(html).not.toContain("<provider>");
    expect(html.match(/<script[^>]*>/gi)).toEqual(['<script src="./callback.js" defer>']);
    expect((await fetch(`${fixture.url}/auth/callback.js`)).headers.get("content-type")).toMatch(/javascript/);
    expect(fixture.oidcClient.exchangeCode).not.toHaveBeenCalled();
  });

  it.each([
    ["GET", "/auth/start"],
    ["GET", "/auth/status"],
    ["POST", "/auth/refresh"],
    ["POST", "/auth/logout"],
    ["POST", "/chat"],
    ["POST", "/check"],
  ])("rejects shared identities on %s %s before touching sessions", async (method, path) => {
    const response = await fetch(`${fixture.url}${path}`, {
      method,
      headers: {Authorization: "Bearer persona"},
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({error: "LibreChat sign-in requires an individual Backstage account."});
    expect(fixture.tokenStore.get).not.toHaveBeenCalled();
    expect(fixture.tokenStore.delete).not.toHaveBeenCalled();
  });
});
