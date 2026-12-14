// Sentry, Node.js runtime: route handlers (lead capture, Postmark webhooks, the
// 19 cron jobs), server actions and page rendering. Loaded by instrumentation.ts.
// A no-op without SENTRY_DSN.
//
// Server-side on purpose: this is an internal operator tool and the public pages
// (/book, /enquire, /m, /u, /share, /lead) handle prospects' personal data, so no
// browser SDK and no session replay. Every event passes through scrubEvent, which
// strips emails and phone numbers and drops request bodies, headers, cookies and
// the user object before anything leaves the server.
import * as Sentry from "@sentry/nextjs";
import { scrubEvent } from "@/lib/sentry-scrub";

const dsn = process.env.SENTRY_DSN;

if (dsn) {
  Sentry.init({
    dsn,
    environment: process.env.VERCEL_ENV ?? "development",
    sampleRate: 1.0,
    // Errors only; no performance tracing.
    tracesSampleRate: 0,
    beforeSend: (event) => scrubEvent(event),
  });
}
