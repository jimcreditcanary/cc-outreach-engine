/**
 * Strips email addresses and phone numbers from text before it leaves for Sentry.
 * The lead route's errors can quote Postmark's response, which may echo the
 * enquirer's address; Sentry should see the shape of a failure, never the person.
 */
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PHONE = /\(?\+?\d[\d\s().-]{7,}\d/g;

export function scrubText(s: string): string {
  return s.replace(EMAIL, "[email]").replace(PHONE, "[phone]");
}

function scrub<T>(value: T): T {
  if (typeof value === "string") return scrubText(value) as T;
  if (Array.isArray(value)) return value.map(scrub) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = scrub(v);
    return out as T;
  }
  return value;
}

type EventLike = {
  message?: string;
  extra?: Record<string, unknown>;
  exception?: { values?: { value?: string }[] };
  request?: { url?: string; query_string?: unknown; data?: unknown; headers?: unknown; cookies?: unknown };
  user?: unknown;
};

/** `beforeSend`: scrub free text, drop request bodies, headers, cookies and any user object. */
export function scrubEvent<E extends EventLike>(event: E): E {
  if (event.message) event.message = scrubText(event.message);
  if (event.extra) event.extra = scrub(event.extra);
  for (const ex of event.exception?.values ?? []) if (ex.value) ex.value = scrubText(ex.value);
  if (event.request) {
    if (event.request.url) event.request.url = scrubText(event.request.url);
    if (event.request.query_string) event.request.query_string = scrub(event.request.query_string);
    delete event.request.data;
    delete event.request.headers;
    delete event.request.cookies;
  }
  delete event.user;
  return event;
}
