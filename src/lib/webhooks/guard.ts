// Postmark webhook guard. In Postmark, turn on HTTP Basic auth for each hook:
// username "postmark", password POSTMARK_INBOUND_WEBHOOK_SECRET. Do not put
// the secret in the URL — query strings are written to access logs.
// Outside development, a missing secret fails closed (500).

export { requirePostmarkSecret } from "@/lib/auth/requireSecret";
