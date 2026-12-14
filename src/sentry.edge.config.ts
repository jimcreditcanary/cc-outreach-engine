// Sentry, Edge runtime. Nothing runs on the edge today; kept in step with the
// server config because Next calls instrumentation in both runtimes.
import * as Sentry from "@sentry/nextjs";
import { scrubEvent } from "@/lib/sentry-scrub";

const dsn = process.env.SENTRY_DSN;

if (dsn) {
  Sentry.init({
    dsn,
    environment: process.env.VERCEL_ENV ?? "development",
    sampleRate: 1.0,
    tracesSampleRate: 0,
    beforeSend: (event) => scrubEvent(event),
  });
}
