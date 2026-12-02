import assert from "node:assert/strict";
import { test } from "node:test";
import { createHandler } from "../netlify/functions/contact-message.js";
import { RedisContactRateLimiter, contactRateLimitKey } from "../src/contact/contactRateLimiter.js";

const origin = "https://gustavopedroricou.com";
const originalEnvironment = { ...process.env };

function setEnvironment(overrides = {}) {
  process.env = {
    ...originalEnvironment,
    CONTACT_ALLOWED_ORIGINS: origin,
    TURNSTILE_SECRET_KEY: "turnstile-secret",
    TURNSTILE_EXPECTED_ACTION: "contact_message",
    TURNSTILE_ALLOWED_HOSTNAMES: "gustavopedroricou.com",
    CONTACT_MAIL_FROM: "portfolio@verified.example.com",
    CONTACT_MAIL_PROVIDER: "resend",
    RESEND_API_KEY: "resend-fixture-key",
    ...overrides
  };
}

function restoreEnvironment() {
  process.env = { ...originalEnvironment };
}

function event({ body = validPayload(), headers = {}, method = "POST" } = {}) {
  return {
    body: JSON.stringify(body),
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      "x-nf-client-connection-ip": "203.0.113.10",
      ...headers
    },
    httpMethod: method
  };
}

function validPayload() {
  return {
    subject: "Research question",
    email: "visitor@example.com",
    message: "Hello from the contact form.",
    turnstileToken: "token-123"
  };
}

function successfulFetch(calls = []) {
  return async (url, options) => {
    calls.push({ url, options });
    if (url.includes("siteverify")) {
      return {
        ok: true,
        json: async () => ({
          success: true,
          hostname: "gustavopedroricou.com",
          action: "contact_message"
        })
      };
    }
    return { ok: true, json: async () => ({ id: "accepted-email-id" }) };
  };
}

test.afterEach(() => {
  restoreEnvironment();
});

test("Turnstile verification precedes sending to the fixed destination with a safe Reply-To", async () => {
  setEnvironment();
  const calls = [];
  const response = await createHandler({
    fetchImpl: successfulFetch(calls),
    rateLimiter: { consume: async () => ({ allowed: true }) }
  })(event({
    body: { ...validPayload(), email: "  visitor+thesis@research.example.com  ", message: "Line one\nLine two" }
  }));

  assert.equal(response.statusCode, 200);
  assert.deepEqual(JSON.parse(response.body), { ok: true });
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /turnstile\/v0\/siteverify$/);
  assert.match(calls[0].options.body, /secret=turnstile-secret/);
  assert.match(calls[0].options.body, /response=token-123/);
  assert.equal(calls[1].url, "https://api.resend.com/emails");
  assert.equal(calls[1].options.headers.Authorization, "Bearer resend-fixture-key");
  assert.deepEqual(JSON.parse(calls[1].options.body), {
    from: "portfolio@verified.example.com",
    to: ["pedrorig@tcd.ie"],
    reply_to: "visitor+thesis@research.example.com",
    subject: "Research question",
    text: "From: visitor+thesis@research.example.com\n\nLine one\nLine two"
  });
  assert.ok(calls.every(({ options }) => options.redirect === "error" && options.signal instanceof AbortSignal));
});

test("existing Postmail delivery remains selected until an explicit Resend cutover", async () => {
  setEnvironment({ CONTACT_MAIL_PROVIDER: "", POSTMAIL_ACCESS_TOKEN: "postmail-fixture" });
  const calls = [];
  const response = await createHandler({
    fetchImpl: successfulFetch(calls),
    rateLimiter: { consume: async () => ({ allowed: true }) }
  })(event());

  assert.equal(response.statusCode, 200);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, "https://postmail.invotes.com/send");
  assert.deepEqual(Object.fromEntries(new URLSearchParams(calls[1].options.body)), {
    access_token: "postmail-fixture",
    subject: "Research question",
    text: "From: visitor@example.com. Message: Hello from the contact form."
  });
});

test("malformed JSON, wrong media type, and invalid payloads are rejected generically", async () => {
  setEnvironment();
  const handler = createHandler({
    fetchImpl: successfulFetch(),
    rateLimiter: { consume: async () => ({ allowed: true }) }
  });

  const malformed = await handler({
    ...event(),
    body: "not-json"
  });
  const wrongType = await handler({
    ...event(),
    headers: { ...event().headers, "Content-Type": "application/x-www-form-urlencoded" }
  });
  const invalid = await handler(event({ body: { ...validPayload(), extra: "nope" } }));

  assert.equal(malformed.statusCode, 400);
  assert.equal(wrongType.statusCode, 415);
  assert.equal(invalid.statusCode, 400);
  assert.deepEqual(JSON.parse(invalid.body), { error: "Invalid request" });
});

test("malformed mailboxes, header controls and visitor-supplied routing are rejected before providers", async () => {
  setEnvironment();
  const calls = [];
  const handler = createHandler({
    fetchImpl: successfulFetch(calls),
    rateLimiter: { consume: async () => assert.fail("Invalid input should not consume rate limit") }
  });
  const invalidUpdates = [
    ...["person@example", ".person@example.com", "first..last@example.com", "person@example..com",
      "person@-example.com", "visitor <person@example.com>", "a@example.com,b@example.com", "é@example.com",
      "person@example.com\r\nBcc: other@example.com", "person@example.com\n", "person@exam\u0000ple.com",
      `${"a".repeat(65)}@example.com`].map(email => ({ email })),
    { subject: "Topic\r\nReply-To: other@example.com" },
    { to: "other@example.com" },
    { reply_to: "other@example.com" }
  ];
  for (const change of invalidUpdates) {
    const response = await handler(event({ body: { ...validPayload(), ...change } }));
    assert.equal(response.statusCode, 400, JSON.stringify(change));
    assert.deepEqual(JSON.parse(response.body), { error: "Invalid request" });
  }
  assert.deepEqual(calls, []);
});

test("unapproved origins are rejected and preflight is narrow", async () => {
  setEnvironment();
  const handler = createHandler({
    fetchImpl: successfulFetch(),
    rateLimiter: { consume: async () => ({ allowed: true }) }
  });

  const rejected = await handler(event({ headers: { Origin: "https://evil.example.com" } }));
  const preflight = await handler(event({
    method: "OPTIONS",
    body: null,
    headers: {
      "access-control-request-method": "POST",
      "access-control-request-headers": "Content-Type"
    }
  }));
  const broadPreflight = await handler(event({
    method: "OPTIONS",
    body: null,
    headers: {
      "access-control-request-method": "POST",
      "access-control-request-headers": "Authorization, Content-Type"
    }
  }));

  assert.equal(rejected.statusCode, 403);
  assert.equal(rejected.headers["Access-Control-Allow-Origin"], undefined);
  assert.equal(preflight.statusCode, 204);
  assert.equal(preflight.headers["Access-Control-Allow-Origin"], origin);
  assert.equal(preflight.headers["Access-Control-Allow-Methods"], "POST, OPTIONS");
  assert.equal(broadPreflight.statusCode, 403);
});

test("missing backend configuration fails closed without contacting providers", async () => {
  for (const overrides of [
    { TURNSTILE_SECRET_KEY: "" },
    { RESEND_API_KEY: "", POSTMAIL_ACCESS_TOKEN: "old-provider-fixture" },
    { CONTACT_MAIL_FROM: "Website <unverified@example.com>" },
    { CONTACT_MAIL_PROVIDER: "unexpected" }
  ]) {
    setEnvironment(overrides);
    const calls = [];
    let rateLimiterCalled = false;
    const response = await createHandler({
      fetchImpl: successfulFetch(calls),
      logger: { error() {} },
      rateLimiter: {
        consume: async () => {
          rateLimiterCalled = true;
          return { allowed: true };
        }
      }
    })(event());

    assert.equal(response.statusCode, 503);
    assert.deepEqual(calls, []);
    assert.equal(rateLimiterCalled, false);
    assert.deepEqual(JSON.parse(response.body), { error: "Service unavailable" });
  }
});

test("bad, expired, replayed, and mismatched Turnstile results never reach the email provider", async () => {
  for (const verification of [
    { success: false, "error-codes": ["invalid-input-response"] },
    { success: false, "error-codes": ["timeout-or-duplicate"] },
    { success: true, hostname: "evil.example.com", action: "contact_message" },
    { success: true, hostname: "gustavopedroricou.com", action: "other_action" },
    {
      success: true,
      hostname: "gustavopedroricou.com",
      action: "contact_message",
      "error-codes": ["timeout-or-duplicate"]
    }
  ]) {
    setEnvironment();
    const calls = [];
    const response = await createHandler({
      fetchImpl: async (url, options) => {
        calls.push({ url, options });
        return { ok: true, json: async () => verification };
      },
      rateLimiter: { consume: async () => ({ allowed: true }) }
    })(event());

    assert.equal(response.statusCode, 400);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://challenges.cloudflare.com/turnstile/v0/siteverify");
  }
});

test("Turnstile network and malformed-provider failures fail closed", async () => {
  setEnvironment();
  const network = await createHandler({
    fetchImpl: async () => { throw new Error("provider secret"); },
    rateLimiter: { consume: async () => ({ allowed: true }) }
  })(event());
  const badResponse = await createHandler({
    fetchImpl: async () => ({ ok: false }),
    rateLimiter: { consume: async () => ({ allowed: true }) }
  })(event());
  const invalidSecret = await createHandler({
    fetchImpl: async () => ({
      ok: true, json: async () => ({ success: false, "error-codes": ["invalid-input-secret"] })
    }),
    rateLimiter: { consume: async () => ({ allowed: true }) }
  })(event());

  assert.equal(network.statusCode, 502);
  assert.equal(badResponse.statusCode, 502);
  assert.equal(invalidSecret.statusCode, 502);
  assert.equal(JSON.parse(network.body).error, "Service unavailable");
});

test("email provider errors and missing acceptance IDs are generic with one delivery attempt", async () => {
  setEnvironment();
  for (const sendResponse of [
    async () => ({ ok: false }),
    async () => ({ ok: true, json: async () => ({ id: "", detail: "private provider detail" }) }),
    async () => ({ ok: true, json: async () => { throw new Error("private provider detail"); } }),
    async () => { throw new Error("private provider detail"); }
  ]) {
    const calls = [];
    const logs = [];
    const response = await createHandler({
      fetchImpl: async (url, options) => {
        calls.push(url);
        return url.includes("siteverify") ? successfulFetch()(url, options) : sendResponse();
      },
      logger: { error: (...args) => logs.push(args) },
      rateLimiter: { consume: async () => ({ allowed: true }) }
    })(event());

    assert.equal(response.statusCode, 502);
    assert.equal(calls.length, 2);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].length, 1);
    assert.doesNotMatch(JSON.stringify(logs), /private provider detail|resend-fixture-key|visitor@example.com/);
    assert.deepEqual(JSON.parse(response.body), { error: "Service unavailable" });
  }
});

test("IP rate limiting blocks before Turnstile and does not use message content in the key", async () => {
  setEnvironment();
  let receivedKey;
  let fetchCalled = false;
  const response = await createHandler({
    fetchImpl: async () => {
      fetchCalled = true;
      return { ok: true };
    },
    rateLimiter: {
      consume: async (key) => {
        receivedKey = key;
        return { allowed: false, retryAfterSeconds: 42 };
      }
    }
  })(event({ body: { ...validPayload(), message: "do-not-store-this" } }));

  assert.equal(response.statusCode, 429);
  assert.equal(response.headers["Retry-After"], "42");
  assert.equal(fetchCalled, false);
  assert.equal(receivedKey, "contact-message:203.0.113.10");
  assert.equal(receivedKey.includes("do-not-store-this"), false);
});

test("contact rate limiting uses Netlify's visitor address and an atomic Redis window", async () => {
  assert.equal(contactRateLimitKey({ headers: { "x-forwarded-for": "203.0.113.12" } }), "contact-message:unknown");
  assert.equal(contactRateLimitKey({ headers: { "x-nf-client-connection-ip": "2001:db8::1" } }), "contact-message:2001:db8::1");
  const calls = [];
  const redis = {
    eval: async (script, keys, args) => {
      calls.push({ script, keys, args });
      return calls.length === 1 ? [1, 900] : [6, 42];
    }
  };
  const limiter = new RedisContactRateLimiter({ redis });
  const key = "contact-message:203.0.113.10";
  assert.deepEqual(await limiter.consume(key), { allowed: true, remaining: 4, retryAfterSeconds: 900 });
  assert.deepEqual(await limiter.consume(key), { allowed: false, remaining: 0, retryAfterSeconds: 42 });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].keys, [`rate-limit:${key}`]);
  assert.deepEqual(calls[0].args, [900]);
  assert.match(calls[0].script, /INCR[\s\S]+TTL[\s\S]+EXPIRE/);
});
