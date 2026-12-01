"use server";

// Edit a deal's veepveep-native line items (deal_line_items, migration 081).
// These are the editable source of truth once the account is on HubSpot Starter
// (no line-item object). Each action revalidates the deal page so the revenue
// dashboard recomputes from the updated items.

import { revalidatePath } from "next/cache";
import { serviceClient } from "@/lib/db/client";
import { currentUserId } from "@/lib/auth/owner";

const str = (v: FormDataEntryValue | null): string | null => {
  const s = String(v ?? "").trim();
  return s === "" ? null : s;
};
const num = (v: FormDataEntryValue | null): number | null => {
  const s = String(v ?? "").trim();
  if (s === "") return null;
  const n = Number(s.replace(/[£$,]/g, ""));
  return Number.isFinite(n) ? n : null;
};

export async function addDealLineItem(formData: FormData): Promise<void> {
  if (!(await currentUserId())) return;
  const dealId = String(formData.get("deal_id") ?? "").trim();
  if (!dealId) return;
  const db = serviceClient();
  const { data: last } = await db
    .from("deal_line_items").select("sort_order")
    .eq("hubspot_deal_id", dealId).order("sort_order", { ascending: false }).limit(1);
  const nextOrder = ((last?.[0] as { sort_order: number } | undefined)?.sort_order ?? -1) + 1;
  await db.from("deal_line_items").insert({
    hubspot_deal_id: dealId,
    name: str(formData.get("name")),
    quantity: num(formData.get("quantity")),
    price: num(formData.get("price")),
    amount: num(formData.get("amount")),
    term: str(formData.get("term")),
    sort_order: nextOrder,
  });
  revalidatePath(`/hot/${dealId}`);
}

export async function updateDealLineItem(formData: FormData): Promise<void> {
  if (!(await currentUserId())) return;
  const id = String(formData.get("id") ?? "").trim();
  const dealId = String(formData.get("deal_id") ?? "").trim();
  if (!id || !dealId) return;
  const db = serviceClient();
  await db.from("deal_line_items").update({
    name: str(formData.get("name")),
    quantity: num(formData.get("quantity")),
    price: num(formData.get("price")),
    amount: num(formData.get("amount")),
    term: str(formData.get("term")),
    updated_at: new Date().toISOString(),
  }).eq("id", id).eq("hubspot_deal_id", dealId);
  revalidatePath(`/hot/${dealId}`);
}

export async function deleteDealLineItem(formData: FormData): Promise<void> {
  if (!(await currentUserId())) return;
  const id = String(formData.get("id") ?? "").trim();
  const dealId = String(formData.get("deal_id") ?? "").trim();
  if (!id || !dealId) return;
  const db = serviceClient();
  await db.from("deal_line_items").delete().eq("id", id).eq("hubspot_deal_id", dealId);
  revalidatePath(`/hot/${dealId}`);
}
