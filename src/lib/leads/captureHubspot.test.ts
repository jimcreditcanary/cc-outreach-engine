import { describe, it, expect, vi, beforeEach } from "vitest";
import { HubSpotError } from "../hubspot/client";

// captureLeadHubspot touches Supabase, HubSpot, Postmark and the inbound mailer.
// Mock every boundary so the test exercises only the contact-create error path.
const createContact = vi.fn();
vi.mock("../db/client", () => ({ serviceClient: () => ({}) }));
vi.mock("../hubspot/repo", () => ({
  hubspotRepo: { createContact: (...a: unknown[]) => createContact(...a), updateContact: vi.fn() },
  findContactByEmail: vi.fn(async () => null),
  findCompanyByName: vi.fn(async () => null),
  createCompany: vi.fn(),
  addContactNote: vi.fn(),
}));
vi.mock("./capture", () => ({
  resolveInboundOwner: vi.fn(async () => ({ ownerId: "o", notifyEmail: null, bookingSlug: null })),
  eventMessage: () => "",
  leadNotificationEmail: () => ({ subject: "", textBody: "", htmlBody: "" }),
  splitLeadName: (n: string) => ({ firstName: n, lastName: "" }),
}));
vi.mock("./invite", () => ({ startLeadInvite: vi.fn(), inviteEnabled: () => false }));
vi.mock("../send/postmark", () => ({ sendTransactional: vi.fn() }));
vi.mock("../mailer/inbound", () => ({ enqueueInboundFollowup: vi.fn() }));

import { captureLeadHubspot, isInvalidEmailError } from "./captureHubspot";

const INVALID_EMAIL_BODY = {
  status: "error",
  category: "VALIDATION_ERROR",
  message: 'Property values were not valid: [{"isValid":false,"message":"Email address x@y is invalid","error":"INVALID_EMAIL","name":"email","details":[]}]',
};

describe("isInvalidEmailError", () => {
  it("matches a HubSpot 400 whose message or body carries INVALID_EMAIL", () => {
    expect(isInvalidEmailError(new HubSpotError(400, INVALID_EMAIL_BODY.message, INVALID_EMAIL_BODY))).toBe(true);
    expect(isInvalidEmailError(new HubSpotError(400, "Property values were not valid", INVALID_EMAIL_BODY))).toBe(true);
  });

  it("ignores other statuses, other 400s and non-HubSpot errors", () => {
    expect(isInvalidEmailError(new HubSpotError(503, INVALID_EMAIL_BODY.message, INVALID_EMAIL_BODY))).toBe(false);
    expect(isInvalidEmailError(new HubSpotError(400, "Property values were not valid", { category: "VALIDATION_ERROR" }))).toBe(false);
    expect(isInvalidEmailError(new Error("INVALID_EMAIL"))).toBe(false);
    expect(isInvalidEmailError(undefined)).toBe(false);
  });
});

describe("captureLeadHubspot when HubSpot rejects the email", () => {
  beforeEach(() => createContact.mockReset());

  it("returns the same controlled result as the local email check", async () => {
    createContact.mockRejectedValueOnce(new HubSpotError(400, INVALID_EMAIL_BODY.message, INVALID_EMAIL_BODY));
    const res = await captureLeadHubspot({ email: "jane@lender.invalid-tld", kind: "lead", source: "website" });
    expect(res).toEqual({ ok: false, error: "A valid email is required." });
    expect(createContact).toHaveBeenCalledTimes(1);
  });

  it("still throws on any other HubSpot failure", async () => {
    createContact.mockRejectedValueOnce(new HubSpotError(503, "upstream unavailable"));
    await expect(captureLeadHubspot({ email: "jane@lender.co.uk", kind: "lead", source: "website" })).rejects.toBeInstanceOf(HubSpotError);
  });
});
