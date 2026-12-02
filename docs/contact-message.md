# Contact Message Flow

The public contact form submits to the backend Netlify Function. The
backend verifies the Cloudflare challenge and validates the reply address
before contacting the mail provider.

## Public contract

```text
POST /.netlify/functions/contact-message
Content-Type: application/json
```

```json
{
  "subject": "Research question",
  "email": "visitor@example.com",
  "message": "Hello.",
  "turnstileToken": "token-from-the-managed-widget"
}
```

Send exactly those four string fields. The subject is 1–200 characters, the
message is 1–5,000 characters, and the token is 1–2,048 characters after
trimming. The backend checks the address with the frontend's validator.js
policy. It accepts a single address with an ASCII local part and a top-level
domain, including plus tags and subdomains. Header control characters are
rejected. Syntax validation does not establish that the visitor owns the
mailbox.

A provider acceptance returns `200 {"ok":true}`. Input or verification
rejection returns `400`, throttling returns `429` with `Retry-After`,
provider or Siteverify failures return `502`, and unavailable backend
configuration or rate-limit storage returns `503`. Provider details,
credentials, tokens and message content stay out of responses and logs.

## Request protections

1. Contact CORS echoes an allowed origin and accepts preflight for POST with
   Content-Type. It allows known portfolio origins and additional origins
   from `CONTACT_ALLOWED_ORIGINS` and `FRONTEND_ORIGIN`.
2. The function rejects malformed or oversized bodies and unexpected fields.
3. Before Siteverify, the function allows five attempts per fifteen minutes
   using Netlify's visitor IP. Upstash stores an atomic counter and expiry
   under the existing contact rate-limit namespace. Local development without
   Upstash uses an in-memory limiter. Requests without a usable platform IP
   share one bucket.
4. Cloudflare must return success, the configured exact action and hostname,
   and an empty or absent error-code list. Expired and replayed tokens fail.
5. In Resend mode, the Netlify Function sends plain text from the configured
   verified sender to `pedrorig@tcd.ie`. The validated visitor address goes
   in Reply-To. The server requires Resend to return an acceptance ID and
   makes one provider request per verified form submission.

See the [Cloudflare server-side validation guide](https://developers.cloudflare.com/turnstile/get-started/server-side-validation/)
and [Resend Send Email API](https://resend.com/docs/api-reference/emails/send-email).

## Production setup

The code can be deployed while the owner configures the new provider.
Without `CONTACT_MAIL_PROVIDER`, the existing Postmail token and routing
continue to be used. Postmail's documented API binds the recipient to the
token and does not provide a Reply-To field. The fixed TCD destination and
Reply-To are available after the explicit Resend cutover. Selecting Resend
without its settings returns `503` and never falls back to Postmail.
[Postmail form documentation](https://postmail.invotes.com/)

- **Cloudflare Turnstile**. Use the existing managed widget or an owner-created
  widget for the actual portfolio hostnames. Put its matching secret in
  `TURNSTILE_SECRET_KEY` on backend Netlify. Set
  `TURNSTILE_EXPECTED_ACTION` to match the browser's `contact_message`
  action, and maintain the exact hosts in `TURNSTILE_ALLOWED_HOSTNAMES`.
  The frontend receives only the matching public
  `REACT_APP_TURNSTILE_SITE_KEY`. A Cloudflare dummy key does not exercise
  these hostname and action checks. [Cloudflare testing documentation](https://developers.cloudflare.com/turnstile/troubleshooting/testing/)
- **Resend**. Sign in to the owner's account and confirm a verified sending
  domain. If a new domain needs verification, agree on the exact sending-only
  DNS records before changing them. Use a provider-verified sending address
  for `CONTACT_MAIL_FROM` and a sending-only key scoped to that domain for
  `RESEND_API_KEY`. The default `resend.dev` sandbox is restricted to the
  account's own address. [Verified domains](https://resend.com/docs/dashboard/domains/introduction)
  · [Sending key permissions](https://resend.com/changelog/new-api-key-permissions)
  · [Sandbox restrictions](https://resend.com/docs/knowledge-base/403-error-resend-dev-domain)
- **Netlify**. Mark the Turnstile secret and Resend key as production
  Functions secrets. The existing `POSTMAIL_ACCESS_TOKEN` is used only in
  legacy mode. After the Resend sender and key are ready, set
  `CONTACT_MAIL_PROVIDER` to `resend` and redeploy the backend to activate
  its environment. Then deploy the frontend public key and test the form.
  Keep the existing Upstash settings for distributed throttling. Configure
  any additional browser origins through `CONTACT_ALLOWED_ORIGINS`.

## Verification

`test/contactMessage.test.js` covers both provider modes, missing
configuration, address and routing validation, Cloudflare rejection, the
fixed recipient and Reply-To, provider acceptance, rate limiting, and CORS.
These tests use mocks. Run `npm test`, a full `npm audit`, and a Netlify
build from a clean checkout before deploying.

After both production settings are active, submit one authorized message
through the browser with a real Turnstile token. Confirm that it arrives in
the TCD inbox and that Reply-To matches the submitted address. Check the
provider event and the inbox if acceptance succeeds but the message is
missing. Inspect provider or function status before retrying an ambiguous
failure.
