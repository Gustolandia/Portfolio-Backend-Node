import isEmail from "validator/lib/isEmail.js";
import { contactRateLimitKey, createContactRateLimiter } from "../../src/contact/contactRateLimiter.js";
import { getHeader } from "../../src/http/headers.js";
import { getMethod } from "../../src/http/request.js";

const TURNSTILE_SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const RESEND_EMAIL_URL = "https://api.resend.com/emails";
const POSTMAIL_URL = "https://postmail.invotes.com/send";
const CONTACT_RECIPIENT = "pedrorig@tcd.ie";
const ALLOWED_METHODS = "POST, OPTIONS";
const ALLOWED_REQUEST_HEADERS = "content-type";
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 20_000;
const ALLOWED_FIELDS = new Set(["subject", "email", "message", "turnstileToken"]);
const HEADER_CONTROLS = /[\u0000-\u001f\u007f\u2028\u2029]/u;

function isContactAddress(address) {
  return !HEADER_CONTROLS.test(address) && isEmail(address, {
    allow_utf8_local_part: false,
    require_tld: true
  });
}

const DEFAULT_CONTACT_ORIGINS = Object.freeze([
  "http://localhost:3000",
  "https://gustavopedroricou.netlify.app",
  "https://gustavopedroricou.com",
  "https://www.gustavopedroricou.com"
]);

function contactOrigins() {
  const configured = [
    process.env.CONTACT_ALLOWED_ORIGINS,
    process.env.FRONTEND_ORIGIN
  ]
    .filter(Boolean)
    .flatMap((value) => value.split(","))
    .map((origin) => origin.trim())
    .filter((origin) => origin && origin !== "*");

  return new Set([...DEFAULT_CONTACT_ORIGINS, ...configured]);
}

function requestOrigin(event = {}) {
  return getHeader(event.headers, "origin")?.trim();
}

function isOriginAllowed(event) {
  const origin = requestOrigin(event);
  return !origin || contactOrigins().has(origin);
}

function corsHeaders(event = {}) {
  const origin = requestOrigin(event);
  const headers = { Vary: "Origin" };

  if (origin && contactOrigins().has(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }

  return headers;
}

function response(event, statusCode, body = null, extraHeaders = {}) {
  const headers = {
    ...corsHeaders(event),
    "Cache-Control": "no-store",
    "Pragma": "no-cache",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders
  };

  if (body === null) {
    return { statusCode, headers, body: "" };
  }

  return {
    statusCode,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...headers
    },
    body: JSON.stringify(body)
  };
}

function errorResponse(event, statusCode, error, extraHeaders = {}) {
  return response(event, statusCode, { error }, extraHeaders);
}

function isJsonContentType(event) {
  const contentType = getHeader(event.headers, "content-type") || "";
  return contentType.split(";", 1)[0].trim().toLowerCase() === "application/json";
}

function requestBody(event) {
  if (!event.body) {
    throw new Error("invalid-body");
  }

  const body = event.isBase64Encoded
    ? Buffer.from(event.body, "base64").toString("utf8")
    : event.body;

  if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) {
    throw new Error("invalid-body");
  }

  return JSON.parse(body);
}

function validatePayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }

  const keys = Object.keys(payload);
  if (keys.length !== ALLOWED_FIELDS.size || keys.some((key) => !ALLOWED_FIELDS.has(key))) {
    return null;
  }

  if (Object.values(payload).some((value) => typeof value !== "string")) {
    return null;
  }

  const subject = payload.subject.trim();
  const email = payload.email.trim();
  const message = payload.message.trim();
  const turnstileToken = payload.turnstileToken.trim();

  if (
    subject.length < 1 ||
    subject.length > 200 ||
    HEADER_CONTROLS.test(payload.subject) ||
    HEADER_CONTROLS.test(payload.email) ||
    !isContactAddress(email) ||
    message.length < 1 ||
    message.length > 5_000 ||
    turnstileToken.length < 1 ||
    turnstileToken.length > 2_048
  ) {
    return null;
  }

  return { subject, email, message, turnstileToken };
}

function configuredTurnstile() {
  const secret = process.env.TURNSTILE_SECRET_KEY?.trim();
  const action = process.env.TURNSTILE_EXPECTED_ACTION?.trim();
  const hostnames = (process.env.TURNSTILE_ALLOWED_HOSTNAMES || "")
    .split(",")
    .map((hostname) => hostname.trim().toLowerCase())
    .filter(Boolean);

  if (!secret || !action || hostnames.length === 0 || hostnames.includes("*")) {
    return null;
  }

  return { secret, action, hostnames: new Set(hostnames) };
}

async function fetchProviderJson(fetchImpl, url, options) {
  const providerResponse = await fetchImpl(url, {
    ...options,
    redirect: "error",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
  return providerResponse?.ok === true ? providerResponse.json() : null;
}

async function verifyTurnstile({ fetchImpl, token, configuration }) {
  const body = new URLSearchParams({
    secret: configuration.secret,
    response: token
  });
  let result;

  try {
    result = await fetchProviderJson(fetchImpl, TURNSTILE_SITEVERIFY_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: body.toString()
    });
  } catch {
    return { ok: false, providerFailure: true };
  }

  if (typeof result?.success !== "boolean") {
    return { ok: false, providerFailure: true };
  }

  const errorCodes = result["error-codes"];
  if (Array.isArray(errorCodes) &&
      errorCodes.some((code) => ["missing-input-secret", "invalid-input-secret", "internal-error"].includes(code))) {
    return { ok: false, providerFailure: true };
  }
  const hostname = typeof result?.hostname === "string"
    ? result.hostname.trim().toLowerCase()
    : "";
  const action = typeof result?.action === "string" ? result.action.trim() : "";
  const hasProviderErrors = Object.hasOwn(result, "error-codes") && (
    !Array.isArray(errorCodes) || errorCodes.length > 0
  );

  if (
    !result.success ||
    hasProviderErrors ||
    !hostname ||
    !configuration.hostnames.has(hostname) ||
    action !== configuration.action
  ) {
    return { ok: false, providerFailure: false };
  }

  return { ok: true, providerFailure: false };
}

function configuredDelivery() {
  const provider = process.env.CONTACT_MAIL_PROVIDER?.trim() || "postmail";
  if (provider === "postmail") {
    const accessToken = process.env.POSTMAIL_ACCESS_TOKEN?.trim();
    return accessToken ? { provider, accessToken } : null;
  }
  if (provider === "resend") {
    const apiKey = process.env.RESEND_API_KEY?.trim();
    const from = process.env.CONTACT_MAIL_FROM?.trim();
    return apiKey && from && isContactAddress(from) ? { provider, apiKey, from } : null;
  }
  return null;
}

async function sendResend({ fetchImpl, subject, email, message, delivery }) {
  const body = {
    from: delivery.from,
    to: [CONTACT_RECIPIENT],
    reply_to: email,
    subject,
    text: `From: ${email}\n\n${message}`
  };

  try {
    const result = await fetchProviderJson(fetchImpl, RESEND_EMAIL_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${delivery.apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body)
    });

    return typeof result?.id === "string" && result.id.trim().length > 0;
  } catch {
    return false;
  }
}

async function sendPostmail({ fetchImpl, subject, email, message, delivery }) {
  const body = new URLSearchParams({
    access_token: delivery.accessToken,
    subject,
    text: `From: ${email}. Message: ${message}`
  });
  try {
    const providerResponse = await fetchImpl(POSTMAIL_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    return providerResponse?.ok === true;
  } catch {
    return false;
  }
}

function validPreflight(event) {
  const requestedMethod = getHeader(event.headers, "access-control-request-method")?.trim().toUpperCase();
  const requestedHeaders = (getHeader(event.headers, "access-control-request-headers") || "")
    .split(",")
    .map((header) => header.trim().toLowerCase())
    .filter(Boolean);

  return requestedMethod === "POST" && requestedHeaders.every((header) => header === ALLOWED_REQUEST_HEADERS);
}

export function createHandler({
  fetchImpl = globalThis.fetch,
  logger = console,
  rateLimiter = createContactRateLimiter()
} = {}) {
  return async function contactMessageHandler(event = {}) {
    const method = getMethod(event);

    if (method === "OPTIONS") {
      if (!isOriginAllowed(event) || !requestOrigin(event) || !validPreflight(event)) {
        return errorResponse(event, 403, "Forbidden");
      }

      return response(event, 204, null, {
        Allow: ALLOWED_METHODS,
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Allow-Methods": ALLOWED_METHODS,
        "Access-Control-Max-Age": "600"
      });
    }

    if (!isOriginAllowed(event)) {
      return errorResponse(event, 403, "Forbidden", { Allow: ALLOWED_METHODS });
    }

    if (method !== "POST") {
      return errorResponse(event, 405, "Method Not Allowed", { Allow: ALLOWED_METHODS });
    }

    if (!isJsonContentType(event)) {
      return errorResponse(event, 415, "Unsupported Media Type");
    }

    let payload;
    try {
      payload = validatePayload(requestBody(event));
    } catch {
      payload = null;
    }

    if (!payload) {
      return errorResponse(event, 400, "Invalid request");
    }

    const turnstile = configuredTurnstile();
    const delivery = configuredDelivery();
    if (!turnstile || !delivery || typeof fetchImpl !== "function") {
      logger.error?.("Contact message configuration is incomplete");
      return errorResponse(event, 503, "Service unavailable");
    }

    let rateLimitResult;
    try {
      rateLimitResult = await rateLimiter.consume(contactRateLimitKey(event));
    } catch {
      logger.error?.("Contact rate limiter failed");
      return errorResponse(event, 503, "Service unavailable");
    }

    if (!rateLimitResult.allowed) {
      return errorResponse(event, 429, "Too many requests", {
        "Retry-After": String(rateLimitResult.retryAfterSeconds || 900)
      });
    }

    const verification = await verifyTurnstile({
      fetchImpl,
      token: payload.turnstileToken,
      configuration: turnstile
    });

    if (!verification.ok) {
      if (verification.providerFailure) {
        logger.error?.("Turnstile provider unavailable");
        return errorResponse(event, 502, "Service unavailable");
      }

      return errorResponse(event, 400, "Unable to verify request");
    }

    const send = delivery.provider === "resend" ? sendResend : sendPostmail;
    if (!(await send({
      fetchImpl,
      subject: payload.subject,
      email: payload.email,
      message: payload.message,
      delivery
    }))) {
      logger.error?.("Contact email provider rejected or did not confirm the request");
      return errorResponse(event, 502, "Service unavailable");
    }

    return response(event, 200, { ok: true });
  };
}

export const handler = createHandler();
