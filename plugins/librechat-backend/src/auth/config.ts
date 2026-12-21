import {Config} from "@backstage/config";

/** OIDC settings resolved from `librechat.auth.oidc`. @internal */
export interface OidcConfig {
  issuer: string;
  clientId: string;
  /** Set for confidential clients (e.g. an Entra "Web" redirect URI). */
  clientSecret?: string;
  audience: string;
  scopes: string[];
}

/** Resolved auth configuration for the plugin. @internal */
export type LibreChatAuthConfig =
  | {method: "apiKey"; oidc?: never}
  | {method: "oidc"; oidc: OidcConfig; excludedUserEntityRefs: string[]};

const BASE_SCOPES = ["openid", "profile", "email", "offline_access"];

/**
 * Reads and validates `librechat.auth` from config.
 *
 * Throws on misconfiguration so the plugin fails fast at startup rather
 * than mid-chat:
 * - method 'oidc' requires the oidc block (issuer, clientId, audience)
 * - method 'oidc' cannot be combined with librechat.allowUnauthenticated
 *   (refresh tokens are keyed by Backstage user identity, which does not
 *   exist on unauthenticated routes)
 *
 * @internal
 */
export function readAuthConfig(config: Config): LibreChatAuthConfig {
  const authConfig = config.getOptionalConfig("librechat.auth");
  const method =
    (authConfig?.getOptionalString("method") as
      | "apiKey"
      | "oidc"
      | undefined) ?? "apiKey";

  if (method !== "oidc") {
    return {method: "apiKey"};
  }

  const allowUnauthenticated =
    config.getOptionalBoolean("librechat.allowUnauthenticated") ?? false;
  if (allowUnauthenticated) {
    throw new Error(
      "librechat.auth.method 'oidc' cannot be combined with " +
        "librechat.allowUnauthenticated: true — OIDC tokens are bound to " +
        "Backstage user identities, which unauthenticated routes do not have.",
    );
  }

  const oidcConfig = authConfig?.getOptionalConfig("oidc");
  if (!oidcConfig) {
    throw new Error(
      "librechat.auth.method is 'oidc' but librechat.auth.oidc is not configured. " +
        "Set issuer, clientId and audience.",
    );
  }

  return {
    method: "oidc",
    excludedUserEntityRefs:
      oidcConfig.getOptionalStringArray("excludedUserEntityRefs") ?? [],
    oidc: {
      issuer: oidcConfig.getString("issuer").replace(/\/+$/, ""),
      clientId: oidcConfig.getString("clientId"),
      clientSecret: oidcConfig.getOptionalString("clientSecret"),
      audience: oidcConfig.getString("audience"),
      scopes: resolveScopes(oidcConfig),
    },
  };
}

/**
 * Explicit `scopes` win. Otherwise the base OIDC scopes plus `apiScope`.
 *
 * Without an API scope, Entra ID issues the access token for Microsoft Graph
 * (wrong audience, no `scp` for LibreChat), so LibreChat rejects it. Failing
 * at startup is clearer than a 401 on every chat message.
 */
function resolveScopes(oidcConfig: Config): string[] {
  const explicit = oidcConfig.getOptionalStringArray("scopes");
  if (explicit) return explicit;
  const apiScope = oidcConfig.getOptionalString("apiScope");
  if (!apiScope) {
    throw new Error(
      "librechat.auth.oidc needs apiScope (e.g. api://<librechat-app-id>/<scope>) " +
        "or an explicit scopes list: without it the identity provider issues an " +
        "access token that is not meant for LibreChat.",
    );
  }
  return [...BASE_SCOPES, apiScope];
}
