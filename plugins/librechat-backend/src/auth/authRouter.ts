import {LoggerService} from "@backstage/backend-plugin-api";
import express from "express";
import Router from "express-promise-router";
import {OidcClient, validateAccessTokenClaims} from "./oidcClient";
import {OidcTokenStore} from "./tokenStore";
import {codeChallengeFor, generateCodeVerifier, generateState} from "./pkce";
import {OidcUserResolver} from "./user";

/** How long a pending authorization request stays valid. */
const PENDING_TTL_MS = 10 * 60 * 1000;
/** Refresh the stored access token when it expires within this window. */
const REFRESH_LEEWAY_MS = 60 * 1000;

// A same-origin asset can run under the portal's existing script-src policy.
const CALLBACK_SCRIPT = `
(() => {
  const {librechatCallback, appOrigin} = document.body.dataset;
  if (window.opener) {
    window.opener.postMessage(JSON.parse(librechatCallback), appOrigin);
    window.close();
  }
})();
`;

interface PendingAuth {
  userEntityRef: string;
  codeVerifier: string;
  browserNonce: string;
  createdAt: number;
}

/** @internal */
export interface AuthRouterOptions {
  logger: LoggerService;
  oidcClient: OidcClient;
  tokenStore: OidcTokenStore;
  resolveOidcUser: OidcUserResolver;
  /** Absolute base URL of this plugin's router, e.g. https://backstage.example.com/api/librechat */
  pluginBaseUrl: string;
  /**
   * Origin of the Backstage frontend (app.baseUrl), the popup's opener.
   * The callback page posts its result only to this origin.
   */
  appOrigin: string;
}

/**
 * Routes implementing the backend-assisted PKCE popup flow:
 *
 *   GET  /auth/start    — requires Backstage auth; 302s the popup to the IdP
 *   GET  /auth/callback — IdP redirect target; posts the result to the opener
 *   GET  /auth/status   — whether the caller has a live OIDC session
 *   POST /auth/refresh  — mint a new access token from the stored refresh token
 *   POST /auth/logout   — delete the stored session
 *
 * Refresh tokens never leave this router. The browser receives only display
 * metadata (user label, expiry) — the backend injects the access token into
 * upstream LibreChat calls itself (see router.ts).
 *
 * @internal
 */
export function createAuthRouter(options: AuthRouterOptions): express.Router {
  const {logger, oidcClient, tokenStore, resolveOidcUser, pluginBaseUrl, appOrigin} =
    options;
  const router = Router();

  const callbackUrl = new URL(
    `${pluginBaseUrl.replace(/\/+$/, "")}/auth/callback`,
  );
  const redirectUri = callbackUrl.href;
  const cookieOptions: express.CookieOptions = {
    httpOnly: true,
    sameSite: "lax",
    secure: callbackUrl.protocol === "https:",
    path: callbackUrl.pathname,
  };

  // In-memory pending requests, keyed by `state`. Popups complete within
  // minutes; persistence across restarts is not required.
  const pending = new Map<string, PendingAuth>();

  function sweepPending() {
    const now = Date.now();
    for (const [state, p] of pending) {
      if (now - p.createdAt > PENDING_TTL_MS) pending.delete(state);
    }
  }

  router.get("/auth/start", async (req, res) => {
    const userEntityRef = await resolveOidcUser(req, res);
    if (!userEntityRef) return;
    sweepPending();

    const state = generateState();
    const codeVerifier = generateCodeVerifier();
    const browserNonce = generateState();
    const url = await oidcClient.buildAuthorizationUrl({
      redirectUri,
      state,
      codeChallenge: codeChallengeFor(codeVerifier),
    });
    pending.set(state, {
      userEntityRef,
      codeVerifier,
      browserNonce,
      createdAt: Date.now(),
    });
    res.set("Cache-Control", "no-store").cookie(browserCookieName(state), browserNonce, {
      ...cookieOptions,
      maxAge: PENDING_TTL_MS,
    });
    logger.debug(`OIDC start for ${userEntityRef}`);

    if (req.accepts(["application/json", "html"]) === "application/json") {
      res.json({authorizationUrl: url});
      return;
    }

    res.redirect(url);
  });

  router.get("/auth/callback.js", (_req, res) => {
    res.type("js").send(CALLBACK_SCRIPT);
  });

  router.get("/auth/callback", async (req, res) => {
    const {code, state, error, error_description: errorDescription} = req.query;
    res.set({"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"});

    const pendingAuth = typeof state === "string" ? pending.get(state) : undefined;
    if (
      typeof state !== "string" ||
      !pendingAuth ||
      Date.now() - pendingAuth.createdAt >= PENDING_TTL_MS
    ) {
      if (typeof state === "string" && pendingAuth) pending.delete(state);
      res.status(400).send(renderCallbackPage(appOrigin, {
        error: "Authorization request expired or invalid",
      }));
      return;
    }

    const cookieName = browserCookieName(state);
    // Both the name and value are URL-safe tokens set by this router.
    const expectedCookie = `${cookieName}=${pendingAuth.browserNonce}`;
    const cookies = req.headers.cookie?.split(";");
    if (!cookies?.some(cookie => cookie.trim() === expectedCookie)) {
      res.status(400).send(renderCallbackPage(appOrigin, {
        error: "Sign-in must finish in the browser that started it",
      }));
      return;
    }

    pending.delete(state);
    res.clearCookie(cookieName, cookieOptions);
    if (typeof error === "string" && error) {
      const message = typeof errorDescription === "string" && errorDescription
        ? errorDescription
        : error;
      logger.warn(`OIDC callback error: ${error}`);
      res.send(renderCallbackPage(appOrigin, {error: message}));
      return;
    }
    if (typeof code !== "string" || !code) {
      res.status(400).send(renderCallbackPage(appOrigin, {error: "Missing authorization code"}));
      return;
    }

    try {
      const tokens = await oidcClient.exchangeCode({
        code,
        redirectUri,
        codeVerifier: pendingAuth.codeVerifier,
      });
      if (!tokens.refreshToken) {
        throw new Error(
          "Identity provider did not return a refresh token — is the offline_access scope granted?",
        );
      }

      const userLabel =
        tokens.idTokenClaims?.email ??
        tokens.idTokenClaims?.preferred_username ??
        tokens.idTokenClaims?.sub;

      await tokenStore.save({
        userEntityRef: pendingAuth.userEntityRef,
        refreshToken: tokens.refreshToken,
        accessToken: tokens.accessToken,
        accessTokenExpiresAt: tokens.expiresAt,
        userLabel,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });

      logger.info(`OIDC session established for ${pendingAuth.userEntityRef}`);
      res.status(200).send(renderCallbackPage(appOrigin, {userLabel}));
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Token exchange failed";
      logger.warn(`OIDC callback exchange failed: ${message}`);
      res.status(200).send(renderCallbackPage(appOrigin, {error: message}));
    }
  });

  router.get("/auth/status", async (req, res) => {
    const userEntityRef = await resolveOidcUser(req, res);
    if (!userEntityRef) return;
    const session = await getFreshSession(userEntityRef);
    if (!session) {
      res.json({connected: false});
      return;
    }
    res.json({
      connected: true,
      userLabel: session.userLabel,
      accessTokenExpiresAt: session.accessTokenExpiresAt,
    });
  });

  router.post("/auth/refresh", async (req, res) => {
    const userEntityRef = await resolveOidcUser(req, res);
    if (!userEntityRef) return;
    const session = await getFreshSession(userEntityRef, true);
    if (!session) {
      res.status(401).json({error: "not_connected"});
      return;
    }
    res.json({
      connected: true,
      userLabel: session.userLabel,
      accessTokenExpiresAt: session.accessTokenExpiresAt,
    });
  });

  router.post("/auth/logout", async (req, res) => {
    const userEntityRef = await resolveOidcUser(req, res);
    if (!userEntityRef) return;
    await tokenStore.delete(userEntityRef);
    logger.info(`OIDC session deleted for ${userEntityRef}`);
    res.status(204).end();
  });

  /**
   * Returns the stored session, refreshing the access token when it is
   * within the leeway window of expiry. Returns undefined when the user has
   * no session or the refresh grant has been revoked.
   */
  async function getFreshSession(
    userEntityRef: string,
    force = false,
  ): Promise<
    | {accessToken: string; accessTokenExpiresAt: number; userLabel?: string}
    | undefined
  > {
    const session = await tokenStore.get(userEntityRef);
    if (!session) return undefined;

    const needsRefresh =
      force || session.accessTokenExpiresAt - REFRESH_LEEWAY_MS < Date.now();
    if (!needsRefresh) {
      return session;
    }

    try {
      const tokens = await oidcClient.refresh(session.refreshToken);
      await tokenStore.updateAccessToken(
        userEntityRef,
        tokens.accessToken,
        tokens.expiresAt,
        tokens.refreshToken, // providers may rotate refresh tokens
      );
      return {
        accessToken: tokens.accessToken,
        accessTokenExpiresAt: tokens.expiresAt,
        userLabel: session.userLabel,
      };
    } catch (err) {
      logger.warn(
        `OIDC refresh failed for ${userEntityRef}: ${
          err instanceof Error ? err.message : err
        }`,
      );
      // A revoked refresh grant means the session is dead — clean it up so
      // /auth/status reports disconnected instead of failing forever.
      await tokenStore.delete(userEntityRef);
      return undefined;
    }
  }

  return router;
}

/**
 * The callback page delivered inside the popup. Posts the outcome to the
 * opener window and closes itself. The page is served from the backend
 * origin but the opener is the frontend, which may be another origin (e.g.
 * :3000 and :7007 in local dev), so the message targets `appOrigin`. The
 * opener checks event.origin against the backend origin. No token material
 * is embedded — only a display label.
 */
export function renderCallbackPage(
  appOrigin: string,
  result: {
  userLabel?: string;
    error?: string;
  },
): string {
  const payload = escapeHtml(
    JSON.stringify({
      type: "librechat-oidc-callback",
      connected: !result.error,
      userLabel: result.userLabel,
      error: result.error,
    }),
  );
  return `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>LibreChat sign-in</title></head>
  <body data-app-origin="${escapeHtml(appOrigin)}" data-librechat-callback="${payload}">
    <p>${
      result.error
        ? `Sign-in failed: ${escapeHtml(result.error)}. You can close this window.`
        : "Sign-in complete. This window will close automatically."
    }</p>
    <script src="./callback.js" defer></script>
  </body>
</html>`;
}

function browserCookieName(state: string): string {
  return `librechat_oidc_${state}`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export {validateAccessTokenClaims};
