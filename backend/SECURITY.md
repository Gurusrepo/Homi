# Rate limits and password recovery

## Rate-limit secret

Production must set `RATE_LIMIT_SECRET` to a dedicated, randomly generated
32-byte secret. Generate it with Node.js:

```js
require("node:crypto").randomBytes(32).toString("base64url")
```

The runtime checks the encoded size and rejects short repeating patterns, but
those checks cannot establish entropy. Generate the value with a CSPRNG and
store it as a deployment secret. The built-in fallback is available only to
isolated test configuration when both `NODE_ENV=test` and
`HOMI_RATE_LIMIT_TEST_MODE=1`; server startup never uses that fallback.

## Recovery budgets

In addition to per-IP limits and the five-attempt limit for each OTP, recovery
has two account-scoped budgets keyed by an HMAC of the normalized email:

- The recovery-request issuance budget defaults to 5 admitted requests per
  UTC-aligned fixed 24-hour window. Requests for unknown email addresses are
  counted as well, keeping admission behavior generic. The budget remains
  until its window expires. Requests do not replace or resend an unexpired
  OTP, so repeated requests cannot invalidate the code already delivered.
- Failed OTP verification defaults to 15 attempts per UTC-aligned fixed
  24-hour window, independent of client IP and OTP ID. Issuing another OTP
  does not reset it. A successful password reset clears it; otherwise it
  expires with the fixed window.
- Reset verification uses the same response for unknown accounts, invalid or
  expired codes, and exhausted per-code attempts.

The limits can be adjusted with `RATE_LIMIT_FORGOT_ACCOUNT_ISSUANCE_DAILY_MAX`
and `RATE_LIMIT_RESET_ACCOUNT_FAILURE_DAILY_MAX`. Because failed attempts can
temporarily block the account owner, the finite window bounds that denial-of-
service impact; it does not create an indefinite lockout. These account
budgets remain enforced when general rate limiting is disabled.

## Registration email verification

New accounts remain unverified until their six-digit email OTP is accepted.
Codes expire after 10 minutes and allow at most five attempts. Existing
accounts are marked verified by the additive migration. Registration and OTP
resends share the configured registration IP and email rate limits.

- `POST /users/register` creates the account and sends the OTP.
- `POST /users/register/resend` accepts `{ "email": "..." }`.
- `POST /users/register/verify` accepts `{ "email": "...", "otp": "123456" }`
  and returns the login response shape `{ "token": "..." }` after verification.

An unverified account cannot log in. The verification transaction consumes the
OTP and marks the account verified before returning the token.
