// GET /onboarding/[id]/upload/[uploadId] — staff-only download of a merchant's
// uploaded document (supporting docs like infosec policy / pentest report, and
// KYC images like passport / proof of address) in its original form. Scoped to
// the case so an id can't be used to read another case's files.
//
// Staff-only by design: the route requires a logged-in operator, and the review
// UI only renders the download link in the staff view (the third-party, read-only
// share view never links originals — it keeps the token-scoped thumbnail).

import { currentUser } from "@/lib/auth/server";
import { serviceClient } from "@/lib/db/client";
import { downloadUpload } from "@/lib/onboarding/uploads";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const SAFE_INLINE_TYPES = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; sandbox",
} as const;

/** Make a filename safe for a Content-Disposition header: strip quotes, path
 *  separators and control chars; fall back to a generic name. */
function safeName(name: string | null): string {
  const base = (name ?? "").replace(/[\\/]/g, "_").replace(/["\r\n\t\x00-\x1f]/g, "").trim();
  return base || "document";
}

/** Lowercase the media type and drop parameters such as charset. */
function normalizedType(contentType: string | null): string {
  return (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
}

export async function GET(req: Request, { params }: { params: Promise<{ id: string; uploadId: string }> }): Promise<Response> {
  const me = await currentUser();
  if (!me) return new Response("Unauthorized", { status: 401 });
  const { id, uploadId } = await params;

  const file = await downloadUpload(serviceClient(), id, uploadId);
  if (!file) return new Response("Not found", { status: 404 });

  const name = safeName(file.filename);
  const mime = normalizedType(file.contentType);
  // ?inline=1 opens allowlisted PDFs/images in the browser; everything else downloads.
  const inline = new URL(req.url).searchParams.get("inline") === "1" && SAFE_INLINE_TYPES.has(mime);
  return new Response(new Uint8Array(file.bytes), {
    headers: {
      "content-type": inline ? mime : "application/octet-stream",
      "content-disposition": `${inline ? "inline" : "attachment"}; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      "cache-control": "private, no-store",
      ...SECURITY_HEADERS,
    },
  });
}
