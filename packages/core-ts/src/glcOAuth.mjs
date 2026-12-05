/**
 * RFC 7636 OAuth2 + PKCE client for GLC Drive (`account.glcode.id`).
 *
 * Reuses the existing GLC OIDC/OAuth2 PKCE flow with refresh token rotation and revocation.
 * Works identically in Browser (Web Crypto API) and Node 22+ (`globalThis.crypto`).
 */

export const DEFAULT_GLC_OAUTH_CONFIG = {
  issuer: "https://account.glcode.id",
  authorizeEndpoint: "https://account.glcode.id/oauth/authorize",
  tokenEndpoint: "https://account.glcode.id/oauth/token",
  revokeEndpoint: "https://account.glcode.id/oauth/revoke",
  driveDavEndpoint: "https://drive.glcode.id/dav/mihon-sync",
  clientId: "msync-web",
  scope: "openid profile offline_access drive:read drive:write",
};

function bytesToBase64Url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  const b64 = typeof btoa === "function" ? btoa(binary) : Buffer.from(bytes).toString("base64");
  return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function generateRandomBase64Url(byteLength = 32) {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export async function computePkceS256Challenge(verifier) {
  const data = new TextEncoder().encode(verifier);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", data);
  return bytesToBase64Url(new Uint8Array(digest));
}

const MAX_OAUTH_STATE_AGE_MS = 10 * 60 * 1000;

function assertHttpsEndpoint(url, label) {
  const value = String(url || "").trim();
  if (!value.toLowerCase().startsWith("https://")) {
    throw new Error(`${label} must use https://`);
  }
}

export class GlcOAuthPkceClient {
  constructor({ config = {}, httpFetch = globalThis.fetch?.bind(globalThis) } = {}) {
    this.config = { ...DEFAULT_GLC_OAUTH_CONFIG, ...config };
    assertHttpsEndpoint(this.config.authorizeEndpoint, "authorizeEndpoint");
    assertHttpsEndpoint(this.config.tokenEndpoint, "tokenEndpoint");
    assertHttpsEndpoint(this.config.revokeEndpoint, "revokeEndpoint");
    this.httpFetch = httpFetch;
  }

  async createAuthorizationRequest({ redirectUri, clientId = this.config.clientId, scope = this.config.scope }) {
    if (!redirectUri) {
      throw new Error("redirectUri is required for OAuth2/PKCE authorization");
    }
    const codeVerifier = generateRandomBase64Url(48);
    const codeChallenge = await computePkceS256Challenge(codeVerifier);
    const state = generateRandomBase64Url(24);
    const params = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      scope,
      state,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    });
    return {
      authorizeUrl: `${this.config.authorizeEndpoint}?${params.toString()}`,
      state,
      codeVerifier,
      redirectUri,
      createdAtMs: Date.now(),
    };
  }

  async exchangeAuthorizationCode({
    code,
    returnedState,
    expectedState,
    codeVerifier,
    redirectUri,
    createdAtMs = null,
    clientId = this.config.clientId,
  }) {
    if (!returnedState || !expectedState || returnedState !== expectedState) {
      throw new Error("OAuth2 state mismatch (possible CSRF); aborting token exchange");
    }
    if (createdAtMs != null && Date.now() - Number(createdAtMs) > MAX_OAUTH_STATE_AGE_MS) {
      throw new Error("OAuth2 authorization state expired (>10 minutes); please sign in again");
    }
    if (!code || !codeVerifier) {
      throw new Error("Missing authorization code or PKCE code_verifier");
    }
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    });
    const res = await this.httpFetch(this.config.tokenEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: body.toString(),
    });
    if (!res.ok) {
      throw new Error(`GLC OAuth token exchange failed: HTTP ${res.status}`);
    }
    const payload = await res.json();
    if (!payload?.access_token) {
      throw new Error("GLC OAuth token response missing access_token");
    }
    const expiresInSec = Number(payload.expires_in) || 3600;
    return {
      accessToken: String(payload.access_token),
      refreshToken: payload.refresh_token ? String(payload.refresh_token) : null,
      tokenType: String(payload.token_type || "Bearer"),
      expiresAtMs: Date.now() + expiresInSec * 1000,
      scope: payload.scope ? String(payload.scope) : this.config.scope,
    };
  }

  async refreshTokens({ refreshToken, clientId = this.config.clientId }) {
    if (!refreshToken) {
      throw new Error("No refresh token available; please sign in again");
    }
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refreshToken,
    });
    const res = await this.httpFetch(this.config.tokenEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: body.toString(),
    });
    if (!res.ok) {
      throw new Error(`GLC OAuth token refresh failed: HTTP ${res.status}`);
    }
    const payload = await res.json();
    if (!payload?.access_token) {
      throw new Error("GLC OAuth refresh response missing access_token");
    }
    const expiresInSec = Number(payload.expires_in) || 3600;
    return {
      accessToken: String(payload.access_token),
      // Always rotate to the newly issued refresh_token when present
      refreshToken: payload.refresh_token ? String(payload.refresh_token) : refreshToken,
      tokenType: String(payload.token_type || "Bearer"),
      expiresAtMs: Date.now() + expiresInSec * 1000,
      scope: payload.scope ? String(payload.scope) : this.config.scope,
    };
  }

  async revokeToken({ token, tokenTypeHint = "refresh_token", clientId = this.config.clientId }) {
    if (!token) return false;
    const body = new URLSearchParams({
      client_id: clientId,
      token,
      token_type_hint: tokenTypeHint,
    });
    const res = await this.httpFetch(this.config.revokeEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: body.toString(),
    });
    return res.ok;
  }
}
