import {readAuthConfig} from "./config";
import {ConfigReader} from "@backstage/config";

describe("readAuthConfig", () => {
  it("defaults to apiKey when no auth block exists", () => {
    const config = new ConfigReader({
      librechat: {baseUrl: "http://localhost", agentId: "agent_1"},
    });
    expect(readAuthConfig(config)).toEqual({method: "apiKey"});
  });

  it("returns apiKey when method is explicitly apiKey", () => {
    const config = new ConfigReader({
      librechat: {
        baseUrl: "http://localhost",
        agentId: "agent_1",
        auth: {method: "apiKey"},
      },
    });
    expect(readAuthConfig(config)).toEqual({method: "apiKey"});
  });

  it("resolves oidc config with the default scopes plus apiScope", () => {
    const config = new ConfigReader({
      librechat: {
        baseUrl: "http://localhost",
        agentId: "agent_1",
        auth: {
          method: "oidc",
          oidc: {
            issuer: "https://login.example.com/tenant/v2.0/",
            clientId: "client-1",
            clientSecret: "s3cret",
            apiScope: "api://librechat/access_as_user",
            audience: "librechat-app-id",
            excludedUserEntityRefs: ["user:default/guest"],
          },
        },
      },
    });
    const result = readAuthConfig(config);
    expect(result).toMatchObject({
      method: "oidc",
      excludedUserEntityRefs: ["user:default/guest"],
    });
    expect(result.oidc).toEqual({
      issuer: "https://login.example.com/tenant/v2.0", // trailing slash stripped
      clientId: "client-1",
      clientSecret: "s3cret",
      audience: "librechat-app-id",
      scopes: [
        "openid",
        "profile",
        "email",
        "offline_access",
        "api://librechat/access_as_user",
      ],
    });
  });

  it("throws when neither apiScope nor scopes is set", () => {
    const config = new ConfigReader({
      librechat: {
        baseUrl: "http://localhost",
        agentId: "agent_1",
        auth: {
          method: "oidc",
          oidc: {
            issuer: "https://issuer.example.com",
            clientId: "client-1",
            audience: "aud",
          },
        },
      },
    });
    expect(() => readAuthConfig(config)).toThrow(/apiScope/);
  });

  it("honours explicit scopes", () => {
    const config = new ConfigReader({
      librechat: {
        baseUrl: "http://localhost",
        agentId: "agent_1",
        auth: {
          method: "oidc",
          oidc: {
            issuer: "https://issuer.example.com",
            clientId: "client-1",
            audience: "aud",
            scopes: ["openid", "api://librechat/.default"],
          },
        },
      },
    });
    expect(readAuthConfig(config).oidc?.scopes).toEqual([
      "openid",
      "api://librechat/.default",
    ]);
  });

  it("throws when method is oidc but the oidc block is missing", () => {
    const config = new ConfigReader({
      librechat: {
        baseUrl: "http://localhost",
        agentId: "agent_1",
        auth: {method: "oidc"},
      },
    });
    expect(() => readAuthConfig(config)).toThrow(/oidc is not configured/);
  });

  it("throws when oidc is combined with allowUnauthenticated", () => {
    const config = new ConfigReader({
      librechat: {
        baseUrl: "http://localhost",
        agentId: "agent_1",
        allowUnauthenticated: true,
        auth: {
          method: "oidc",
          oidc: {
            issuer: "https://issuer.example.com",
            clientId: "client-1",
            audience: "aud",
          },
        },
      },
    });
    expect(() => readAuthConfig(config)).toThrow(/allowUnauthenticated/);
  });
});
