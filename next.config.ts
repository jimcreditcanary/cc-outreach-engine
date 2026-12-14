import type { NextConfig } from "next";
import { config } from "dotenv";
import { withSentryConfig } from "@sentry/nextjs/config";

// Force .env.local values to win over the shell. Without this, an empty
// ANTHROPIC_API_KEY exported in the shell beats the real one in .env.local
// (Next gives shell env priority), so server actions crash with
// "Missing ANTHROPIC_API_KEY". Safe in dev; on Vercel there's no .env.local.
config({ path: ".env.local", override: true });

const nextConfig: NextConfig = {
  // pdf-parse and mammoth do native-ish work at module load (pdf-parse pokes
  // `Object.defineProperty` on things webpack mangles in the RSC bundle and
  // dies with "Object.defineProperty called on non-object"). Marking them
  // external tells Next to load them as regular Node deps at runtime rather
  // than try to bundle them. node-ical is in the same boat: its rrule-temporal
  // dependency ships a Temporal/BigInt polyfill Turbopack's runtime mangles
  // ("s.BigInt is not a function" at build-time page collection).
  serverExternalPackages: ["unpdf", "mammoth", "node-ical", "docxtemplater", "pizzip"],
  // Proposal uploads are PDF/DOCX — easily larger than the default 1MB
  // server-action limit. Bump to 25MB.
  experimental: {
    serverActions: {
      bodySizeLimit: "25mb",
    },
  },
  // The onboarding doc-generation templates are read from disk at runtime, so
  // they must be traced into the serverless function bundle (they aren't code,
  // so Next won't include them automatically).
  outputFileTracingIncludes: {
    "/onboarding/**": ["./src/lib/onboarding/templates/**"],
    // The Docs tab reads docs/*.md from disk at runtime (not code → not traced
    // automatically), so include the folder for the /docs routes.
    "/docs/**": ["./docs/**/*.md"],
    "/docs": ["./docs/**/*.md"],
  },
};

// Sentry: source maps are uploaded only on Vercel production builds that have
// SENTRY_AUTH_TOKEN (org and project come from SENTRY_ORG / SENTRY_PROJECT).
// Everywhere else the wrapper is inert, so local and preview builds are unchanged.
const canUpload = process.env.VERCEL_ENV === "production" && Boolean(process.env.SENTRY_AUTH_TOKEN);

export default withSentryConfig(nextConfig, {
  silent: !canUpload,
  telemetry: false,
  sourcemaps: { disable: !canUpload },
});
