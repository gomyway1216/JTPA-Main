"use server";

import { createHash } from "crypto";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { revalidatePath, updateTag } from "next/cache";

import { routing } from "@/i18n/routing";
import { requireAdmin, requireUser } from "@/lib/auth/session";
import { checkInWindowState, generateCheckInTokenString } from "@/lib/check-in";
import { EVENTS_TAG } from "@/lib/data/cache-tags";
import {
  checkInTokenRef,
  resolveCheckInToken,
} from "@/lib/data/check-in-token";
import { plainify } from "@/lib/data/serialize";
import { adminAuth, adminDb } from "@/lib/firebase/admin";
import type { EventDoc, RsvpDoc } from "@/lib/types";

export type CheckInError =
  | "EVENT_NOT_FOUND"
  | "EVENT_CANCELLED"
  | "INVALID_TOKEN"
  | "TOKEN_NOT_SET"
  | "TOO_EARLY"
  | "TOO_LATE"
  | "MISSING_DATES";

class CheckInActionError extends Error {
  constructor(public code: CheckInError) {
    super(code);
  }
}

function revalidateLocalizedPath(path: string): void {
  revalidatePath(path);
  for (const locale of routing.locales) {
    revalidatePath(`/${locale}${path}`);
  }
}

// Admin-only: generate (or rotate) the QR-code token for an event. Returns
// the new token so the admin page can render the updated QR without a full
// page refresh.
export async function generateCheckInToken(eventId: string): Promise<string> {
  await requireAdmin();
  const ref = adminDb().collection("events").doc(eventId);
  const snap = await ref.get();
  if (!snap.exists) throw new CheckInActionError("EVENT_NOT_FOUND");
  const token = generateCheckInTokenString();
  const now = Timestamp.now();
  await checkInTokenRef(eventId).set({ token, updatedAt: now });
  // Clear any legacy copy on the (publicly readable) event doc.
  await ref.update({
    checkInToken: FieldValue.delete(),
    updatedAt: now,
  });
  revalidatePath(`/admin/events/${eventId}/checkin`);
  return token;
}

// Validates token + day-window. Throws on failure; returns the EventDoc on
// success so callers can re-use it without a second read.
async function loadValidatedEvent(
  eventId: string,
  token: string,
  tx?: FirebaseFirestore.Transaction,
): Promise<{
  ref: FirebaseFirestore.DocumentReference;
  data: EventDoc;
}> {
  const ref = adminDb().collection("events").doc(eventId);
  const snap = tx ? await tx.get(ref) : await ref.get();
  if (!snap.exists) throw new CheckInActionError("EVENT_NOT_FOUND");
  const data = snap.data() as EventDoc;
  const tokenRef = checkInTokenRef(eventId);
  const tokenSnap = tx ? await tx.get(tokenRef) : await tokenRef.get();
  const expectedToken = resolveCheckInToken(tokenSnap, data.checkInToken);
  if (data.status === "cancelled") {
    throw new CheckInActionError("EVENT_CANCELLED");
  }
  if (!expectedToken) throw new CheckInActionError("TOKEN_NOT_SET");
  if (expectedToken !== token) {
    throw new CheckInActionError("INVALID_TOKEN");
  }
  const window = checkInWindowState(data);
  if (window === "too_early") throw new CheckInActionError("TOO_EARLY");
  if (window === "too_late") throw new CheckInActionError("TOO_LATE");
  if (window === "missing_dates") {
    throw new CheckInActionError("MISSING_DATES");
  }
  return { ref, data };
}

export interface CheckInResult {
  rsvp: RsvpDoc;
  alreadyCheckedIn: boolean;
}

export type AddAdminAttendeeError =
  | "INVALID_INPUT"
  | "USER_NOT_FOUND"
  | "EVENT_NOT_FOUND"
  | "UNKNOWN";

export type AddAdminAttendeeInput =
  | {
      eventId: string;
      kind: "user";
      uid: string;
    }
  | {
      eventId: string;
      kind: "guest";
      displayName: string;
      email?: string;
      affiliation?: string;
    };

export type AddAdminAttendeeResult =
  | { ok: true; rsvp: RsvpDoc; alreadyAttended: boolean }
  | { ok: false; error: AddAdminAttendeeError };

export type AdminAttendeeUserOption = {
  uid: string;
  email: string | null;
  displayName: string | null;
};

function normalizeAttendanceCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : 0;
}

function cleanText(value: unknown, maxLength: number): string {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLength);
}

function guestRsvpId({
  email,
  displayName,
  affiliation,
}: {
  email: string;
  displayName: string;
  affiliation: string;
}): string {
  const key = email
    ? `email:${email.toLowerCase()}`
    : `name:${displayName.toLowerCase()}|affiliation:${affiliation.toLowerCase()}`;
  const hash = createHash("sha256")
    .update(key)
    .digest("hex")
    .slice(0, 32);
  return `guest_${hash}`;
}

function userMatchesQuery(user: AdminAttendeeUserOption, query: string): boolean {
  return (
    (user.email ?? "").toLowerCase().includes(query) ||
    (user.displayName ?? "").toLowerCase().includes(query)
  );
}

export async function searchAdminAttendeeUsers(
  query: string,
): Promise<AdminAttendeeUserOption[]> {
  await requireAdmin();
  const q = cleanText(query, 120).toLowerCase();
  if (q.length < 2) return [];

  const users = new Map<string, AdminAttendeeUserOption>();
  if (q.includes("@")) {
    try {
      const exact = await adminAuth().getUserByEmail(q);
      users.set(exact.uid, {
        uid: exact.uid,
        email: exact.email ?? null,
        displayName: exact.displayName ?? null,
      });
    } catch (err) {
      if (
        !(
          typeof err === "object" &&
          err !== null &&
          "code" in err &&
          (err as { code?: unknown }).code === "auth/user-not-found"
        )
      ) {
        throw err;
      }
    }
  }

  const pageSize = 1000;
  const resultLimit = 40;
  let pageToken: string | undefined;
  do {
    const page = await adminAuth().listUsers(pageSize, pageToken);
    for (const user of page.users) {
      const option = {
        uid: user.uid,
        email: user.email ?? null,
        displayName: user.displayName ?? null,
      };
      if (userMatchesQuery(option, q)) {
        users.set(user.uid, option);
        if (users.size >= resultLimit) break;
      }
    }
    pageToken = page.pageToken;
  } while (pageToken && users.size < resultLimit);

  return Array.from(users.values()).slice(0, resultLimit);
}

// Signed-in user (Google account) self-check-in. Creates a walk-in RSVP if
// one doesn't already exist, sets `attendedAt`, and bumps both the event's
// `attendanceCount` and the user's `eventAttendanceCount` transactionally.
// Idempotent: calling twice returns the same doc with `alreadyCheckedIn=true`
// on the second call.
export async function selfCheckIn(
  eventId: string,
  token: string,
): Promise<CheckInResult> {
  const user = await requireUser();
  const result = await adminDb().runTransaction(async (tx) => {
    const { ref: eventRef, data: event } = await loadValidatedEvent(
      eventId,
      token,
      tx,
    );
    const rsvpRef = eventRef.collection("rsvps").doc(user.uid);
    const rsvpSnap = await tx.get(rsvpRef);
    const now = Timestamp.now();
    const prior = rsvpSnap.exists ? (rsvpSnap.data() as RsvpDoc) : null;

    const alreadyCheckedIn = !!prior?.attendedAt;
    const wasCountedAsRsvp =
      prior && (prior.status === "confirmed" || prior.status === "waitlist");
    const userRef = adminDb().collection("users").doc(user.uid);
    const userSnap = alreadyCheckedIn ? null : await tx.get(userRef);

    const doc: RsvpDoc = {
      uid: user.uid,
      displayName: prior?.displayName || user.displayName || user.email,
      email: prior?.email || user.email,
      affiliation: prior?.affiliation ?? "",
      role: prior?.role ?? "attendee",
      // Walk-ins go straight to confirmed even if capacity is over —
      // they're physically here, kicking them to the waitlist is silly.
      status: "confirmed",
      surveyResponses: prior?.surveyResponses ?? {},
      presentationTitle: prior?.presentationTitle,
      presentationAbstract: prior?.presentationAbstract,
      attendedAt: prior?.attendedAt ?? now,
      isGuest: prior?.isGuest,
      createdAt: prior?.createdAt ?? now,
      updatedAt: now,
    };
    tx.set(rsvpRef, doc);

    const eventPatch: Record<string, FirebaseFirestore.FieldValue | Date> = {};
    if (!wasCountedAsRsvp) {
      eventPatch.rsvpCount = FieldValue.increment(1);
    } else if (prior?.status === "waitlist") {
      // Promote from waitlist when they actually show up.
      eventPatch.rsvpCount = FieldValue.increment(1);
      eventPatch.waitlistCount = FieldValue.increment(-1);
    }
    // presenterCount tracks confirmed presenters. New doc is always
    // confirmed; prior might have been waitlist-presenter or
    // cancelled-presenter, both of which were excluded from the count.
    // Bumping here keeps the denormalized counter consistent.
    const newIsConfirmedPresenter = doc.role === "presenter";
    const priorWasConfirmedPresenter =
      prior?.status === "confirmed" && prior.role === "presenter";
    if (newIsConfirmedPresenter && !priorWasConfirmedPresenter) {
      eventPatch.presenterCount = FieldValue.increment(1);
    }
    if (!alreadyCheckedIn) {
      eventPatch.attendanceCount = FieldValue.increment(1);
    }
    if (Object.keys(eventPatch).length > 0) {
      eventPatch.updatedAt = now.toDate();
      tx.update(eventRef, eventPatch);
    }
    if (!alreadyCheckedIn && userSnap?.exists) {
      tx.update(userRef, {
        eventAttendanceCount:
          normalizeAttendanceCount(userSnap.get("eventAttendanceCount")) + 1,
        updatedAt: now,
      });
    }

    return { rsvp: doc, alreadyCheckedIn, eventSlug: event.slug };
  });

  // Walk-in check-ins can bump rsvpCount — expire the cached / + /events
  // lists (src/lib/data/cached.ts) in both locales.
  updateTag(EVENTS_TAG);
  revalidateLocalizedPath("/events");
  revalidateLocalizedPath(`/events/${result.eventSlug}`);
  revalidateLocalizedPath("/admin/attendees");
  revalidateLocalizedPath("/admin/users");
  revalidateLocalizedPath("/my");
  revalidateLocalizedPath("/my/rsvps");
  revalidateLocalizedPath(`/u/${user.uid}`);
  return { rsvp: plainify(result.rsvp), alreadyCheckedIn: result.alreadyCheckedIn };
}

// Admin manual check-in / un-check-in for the attendees table. Useful as a
// fallback when someone can't get the QR working at the door.
export async function setAttendance(
  eventId: string,
  rsvpUid: string,
  attended: boolean,
): Promise<void> {
  await requireAdmin();
  const eventRef = adminDb().collection("events").doc(eventId);
  const rsvpRef = eventRef.collection("rsvps").doc(rsvpUid);
  await adminDb().runTransaction(async (tx) => {
    const rsvpSnap = await tx.get(rsvpRef);
    if (!rsvpSnap.exists) throw new Error("RSVP_NOT_FOUND");
    const prior = rsvpSnap.data() as RsvpDoc;
    const wasCheckedIn = !!prior.attendedAt;
    if (wasCheckedIn === attended) return;
    const now = Timestamp.now();
    const userRef = adminDb().collection("users").doc(rsvpUid);
    const userSnap = prior.isGuest ? null : await tx.get(userRef);
    tx.update(rsvpRef, {
      attendedAt: attended ? now : FieldValue.delete(),
      updatedAt: now,
    });
    tx.update(eventRef, {
      attendanceCount: FieldValue.increment(attended ? 1 : -1),
      updatedAt: now,
    });
    if (userSnap?.exists) {
      const current = normalizeAttendanceCount(
        userSnap.get("eventAttendanceCount"),
      );
      tx.update(userRef, {
        eventAttendanceCount: Math.max(0, current + (attended ? 1 : -1)),
        updatedAt: now,
      });
    }
  });
  revalidatePath(`/admin/attendees`);
  revalidatePath("/admin/users");
  revalidatePath(`/u/${rsvpUid}`);
}

// Admin-only historical/manual attendee creation. This is for cases where
// someone attended without using the website: admins can attach attendance to
// an existing site user, or create a guest attendee row when no account exists.
export async function addAdminAttendee(
  input: AddAdminAttendeeInput,
): Promise<AddAdminAttendeeResult> {
  await requireAdmin();
  const eventId = cleanText(input.eventId, 200);
  if (!eventId) return { ok: false, error: "INVALID_INPUT" };

  let attendee:
    | {
        rsvpUid: string;
        displayName: string;
        email: string;
        affiliation: string;
        isGuest: false;
      }
    | {
        rsvpUid: string;
        displayName: string;
        email: string;
        affiliation: string;
        isGuest: true;
      };

  if (input.kind === "user") {
    const uid = cleanText(input.uid, 200);
    if (!uid) return { ok: false, error: "INVALID_INPUT" };
    try {
      const user = await adminAuth().getUser(uid);
      const email = user.email ?? "";
      attendee = {
        rsvpUid: uid,
        displayName: user.displayName || email || "User",
        email,
        affiliation: "",
        isGuest: false,
      };
    } catch (err) {
      if (
        typeof err === "object" &&
        err !== null &&
        "code" in err &&
        (err as { code?: unknown }).code === "auth/user-not-found"
      ) {
        return { ok: false, error: "USER_NOT_FOUND" };
      }
      throw err;
    }
  } else if (input.kind === "guest") {
    const displayName = cleanText(input.displayName, 120);
    const email = cleanText(input.email, 320).toLowerCase();
    const affiliation = cleanText(input.affiliation, 200);
    if (!displayName) return { ok: false, error: "INVALID_INPUT" };
    attendee = {
      rsvpUid: guestRsvpId({ email, displayName, affiliation }),
      displayName,
      email,
      affiliation,
      isGuest: true,
    };
  } else {
    return { ok: false, error: "INVALID_INPUT" };
  }

  const result = await adminDb().runTransaction(async (tx) => {
    const eventRef = adminDb().collection("events").doc(eventId);
    const eventSnap = await tx.get(eventRef);
    if (!eventSnap.exists) {
      return { ok: false as const, error: "EVENT_NOT_FOUND" as const };
    }

    const event = eventSnap.data() as EventDoc;
    const rsvpRef = eventRef.collection("rsvps").doc(attendee.rsvpUid);
    const rsvpSnap = await tx.get(rsvpRef);
    const prior = rsvpSnap.exists ? (rsvpSnap.data() as RsvpDoc) : null;
    const alreadyAttended = !!prior?.attendedAt;
    const wasCountedAsRsvp =
      prior && (prior.status === "confirmed" || prior.status === "waitlist");
    const now = Timestamp.now();

    const userRef = attendee.isGuest
      ? null
      : adminDb().collection("users").doc(attendee.rsvpUid);
    const userSnap =
      userRef && !alreadyAttended ? await tx.get(userRef) : null;

    const doc: RsvpDoc = {
      uid: attendee.rsvpUid,
      displayName: prior?.displayName || attendee.displayName,
      email: prior?.email || attendee.email,
      affiliation: prior?.affiliation || attendee.affiliation,
      role: prior?.role ?? "attendee",
      status: "confirmed",
      surveyResponses: prior?.surveyResponses ?? {},
      presentationTitle: prior?.presentationTitle,
      presentationAbstract: prior?.presentationAbstract,
      attendedAt: prior?.attendedAt ?? now,
      ...(attendee.isGuest ? { isGuest: true } : {}),
      createdAt: prior?.createdAt ?? now,
      updatedAt: now,
    };
    tx.set(rsvpRef, doc);

    const eventPatch: Record<string, FirebaseFirestore.FieldValue | Date> = {};
    if (!wasCountedAsRsvp) {
      eventPatch.rsvpCount = FieldValue.increment(1);
    } else if (prior?.status === "waitlist") {
      eventPatch.rsvpCount = FieldValue.increment(1);
      eventPatch.waitlistCount = FieldValue.increment(-1);
    }

    const newIsConfirmedPresenter = doc.role === "presenter";
    const priorWasConfirmedPresenter =
      prior?.status === "confirmed" && prior.role === "presenter";
    if (newIsConfirmedPresenter && !priorWasConfirmedPresenter) {
      eventPatch.presenterCount = FieldValue.increment(1);
    }
    if (!alreadyAttended) {
      eventPatch.attendanceCount = FieldValue.increment(1);
    }
    if (Object.keys(eventPatch).length > 0) {
      eventPatch.updatedAt = now.toDate();
      tx.update(eventRef, eventPatch);
    }

    if (userRef && userSnap?.exists && !alreadyAttended) {
      tx.update(userRef, {
        eventAttendanceCount:
          normalizeAttendanceCount(userSnap.get("eventAttendanceCount")) + 1,
        updatedAt: now,
      });
    }

    return {
      ok: true as const,
      rsvp: doc,
      alreadyAttended,
      eventSlug: event.slug,
    };
  });

  if (!result.ok) return result;

  updateTag(EVENTS_TAG);
  revalidateLocalizedPath("/events");
  revalidateLocalizedPath(`/events/${result.eventSlug}`);
  revalidateLocalizedPath("/admin/attendees");
  revalidateLocalizedPath("/admin/users");
  if (!result.rsvp.isGuest) {
    revalidateLocalizedPath("/my");
    revalidateLocalizedPath("/my/rsvps");
    revalidateLocalizedPath(`/u/${result.rsvp.uid}`);
  }
  return {
    ok: true,
    rsvp: plainify(result.rsvp),
    alreadyAttended: result.alreadyAttended,
  };
}
