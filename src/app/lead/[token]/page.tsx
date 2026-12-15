// Public docs-request detail page (double opt-in, migration 079). Reached from
// the "Just see the docs" link in the choice email. Asks one qualifying
// question, then writes the CRM lead. No auth (renders bare — see root layout).

import { serviceClient } from "@/lib/db/client";
import { getPendingByToken } from "@/lib/leads/pendingRequest";
import { submitLeadDetailAction } from "./actions";

export const dynamic = "force-dynamic";

const DEVELOPERS_URL = "https://www.creditcanary.co.uk/developers";

function Card({ children }: { children: React.ReactNode }) {
  return (
    <main className="flex min-h-[100dvh] items-center justify-center bg-slate-50 px-4 py-10">
      <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-7 shadow-sm">
        <div className="mb-5 text-sm font-extrabold tracking-tight text-[#003566]">Credit Canary</div>
        {children}
      </div>
    </main>
  );
}

export default async function LeadDetailPage({
  params, searchParams,
}: {
  params: Promise<{ token: string }>;
  searchParams: Promise<{ done?: string; error?: string }>;
}) {
  const { token } = await params;
  const sp = await searchParams;

  if (sp.done === "1") {
    return (
      <Card>
        <h1 className="mb-2 text-xl font-semibold text-slate-900">Thanks — that&apos;s everything we need.</h1>
        <p className="text-sm leading-6 text-slate-600">A member of our team will be in touch within one business day with your developer documentation and API access details.</p>
      </Card>
    );
  }

  const pending = await getPendingByToken(serviceClient(), token);
  if (!pending) {
    return (
      <Card>
        <h1 className="mb-2 text-xl font-semibold text-slate-900">This link has expired.</h1>
        <p className="text-sm leading-6 text-slate-600">Links are valid for 7 days or until used. Please <a href={DEVELOPERS_URL} className="font-medium text-[#003566] underline">request access again</a>.</p>
      </Card>
    );
  }

  return (
    <Card>
      <h1 className="mb-1 text-xl font-semibold text-slate-900">One quick question</h1>
      <p className="mb-4 text-sm leading-6 text-slate-600">Tell us what you&rsquo;re looking to build so we can point you to the right APIs.</p>
      {sp.error === "detail" && (
        <p className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">Please add a little more detail (a sentence is plenty).</p>
      )}
      {sp.error === "link" && (
        <p className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">That link has expired — please <a href={DEVELOPERS_URL} className="underline">request access again</a>.</p>
      )}
      <form action={submitLeadDetailAction} className="space-y-4">
        <input type="hidden" name="token" value={token} />
        <div>
          <label htmlFor="use_case" className="mb-1.5 block text-sm font-semibold text-slate-700">Describe your use case</label>
          <textarea id="use_case" name="use_case" required rows={4}
            placeholder="e.g. I'm looking to validate bank details before paying out to customers"
            className="w-full resize-y rounded-xl border border-slate-200 px-4 py-3 text-sm text-slate-900 placeholder:text-slate-300 focus:border-[#003566] focus:outline-none focus:ring-2 focus:ring-[#003566]/20" />
        </div>
        <button type="submit" className="w-full rounded-xl bg-[#003566] px-6 py-3.5 text-sm font-semibold text-white transition-colors hover:bg-[#002a52]">
          Send my request
        </button>
      </form>
      <p className="mt-3 text-xs leading-5 text-slate-400">{pending.company ? `For ${pending.company}. ` : ""}We&rsquo;ll reply to {pending.email}.</p>
    </Card>
  );
}
