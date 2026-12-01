import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { createAdminSessionService } from "../src/admin/adminSessionService.js";
import { createAuthService } from "../src/auth/authService.js";

test("authenticates requests with the configured API key", async () => {
  const authService = createAuthService({
    getApiKey: () => "test-api-key"
  });

  const result = await authService.authenticateEvent({
    headers: {
      "x-api-key": "test-api-key"
    }
  });

  assert.equal(result.authenticated, true);
  assert.equal(result.principal.type, "api-key");
});

test("rejects missing or invalid authentication credentials", async () => {
  const authService = createAuthService({
    getApiKey: () => "test-api-key"
  });

  const missingResult = await authService.authenticateEvent({
    headers: {}
  });
  const invalidResult = await authService.authenticateEvent({
    headers: {
      "x-api-key": "wrong-key"
    }
  });

  assert.equal(missingResult.authenticated, false);
  assert.equal(invalidResult.authenticated, false);
});

test("issues and verifies admin JWT bearer tokens", async () => {
  const authService = createAuthService({
    getJwtSecret: () => "a-test-secret-that-is-long-enough-for-hs256"
  });

  const token = await authService.issueAdminToken({
    subject: "gustavo"
  });
  const result = await authService.authenticateEvent({
    headers: {
      authorization: `Bearer ${token}`
    }
  });

  assert.equal(result.authenticated, true);
  assert.equal(result.principal.type, "jwt");
  assert.equal(result.principal.subject, "gustavo");
});

test("accepts existing HS256 bearer tokens and session cookies without reissuing them", async () => {
  const key = "test-only-signing-key-for-legacy-portfolio-tokens";
  const issuedAt = Math.floor(Date.now() / 1000);
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const signLegacyToken = (claims) => {
    const header = encode({ alg: "HS256" });
    const payload = encode({
      iss: "portfolio-backend", iat: issuedAt, exp: issuedAt + 900, ...claims
    });
    const input = `${header}.${payload}`;
    const signature = createHmac("sha256", key).update(input).digest("base64url");
    return `${input}.${signature}`;
  };

  const auth = createAuthService({ getJwtSecret: () => key });
  const bearer = signLegacyToken({ aud: "portfolio-admin", sub: "example-admin", role: "admin" });
  const authorization = await auth.authenticateEvent({ headers: { authorization: `Bearer ${bearer}` } });
  assert.equal(authorization.authenticated, true);
  assert.equal(authorization.principal.subject, "example-admin");

  const email = "admin@example.org";
  const csrfToken = "csrf-for-existing-session";
  const sessions = createAdminSessionService({ getSessionSecret: () => key, cookieName: "portfolio_admin_session" });
  const cookie = signLegacyToken({ aud: "portfolio-admin-session", sub: email, email, csrfToken });
  const event = { headers: { cookie: `portfolio_admin_session=${cookie}`, "x-csrf-token": csrfToken } };
  const session = await sessions.readSession(event);
  assert.deepEqual(session, { authenticated: true, csrfToken, user: { email } });
  assert.equal(sessions.validateCsrfToken(event, session), true);
  assert.equal(sessions.validateCsrfToken({ headers: { "x-csrf-token": "wrong-token" } }, session), false);
});
