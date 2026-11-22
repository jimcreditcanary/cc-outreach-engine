"use server";

import { redirect } from "next/navigation";
import { serviceClient } from "@/lib/db/client";
import { completePendingRequest } from "@/lib/leads/pendingRequest";

/** Docs path: record the use case and write the CRM lead. On success the page
 *  shows "someone will be in touch". */
export async function submitLeadDetailAction(formData: FormData): Promise<void> {
  const token = String(formData.get("token") ?? "").trim();
  const useCase = String(formData.get("use_case") ?? "");
  if (!token) redirect("https://www.creditcanary.co.uk/developers");
  if (useCase.trim().length < 8) redirect(`/lead/${encodeURIComponent(token)}?error=detail`);
  const res = await completePendingRequest(serviceClient(), token, useCase);
  redirect(`/lead/${encodeURIComponent(token)}?${res.ok ? "done=1" : "error=link"}`);
}
