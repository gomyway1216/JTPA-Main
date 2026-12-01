import "server-only";

import { adminDb } from "@/lib/firebase/admin";

// The QR check-in token lives in `events/{id}/private/checkIn`, a document
// no client can read (no matching rule in firestore.rules), rather than on
// the event doc.
export function checkInTokenRef(
  eventId: string,
): FirebaseFirestore.DocumentReference {
  return adminDb()
    .collection("events")
    .doc(eventId)
    .collection("private")
    .doc("checkIn");
}

// Resolve the event's current token from a snapshot of the protected doc.
// Falls back to the legacy `checkInToken` field on the event doc for
// tokens generated before the move; regenerating the token clears it.
export function resolveCheckInToken(
  privateSnap: { exists: boolean; get: (field: string) => unknown } | null,
  legacyToken: string | undefined,
): string | undefined {
  const token = privateSnap?.exists ? privateSnap.get("token") : undefined;
  if (typeof token === "string" && token.length > 0) return token;
  return legacyToken || undefined;
}

export async function getCheckInToken(event: {
  id: string;
  checkInToken?: string;
}): Promise<string | undefined> {
  const snap = await checkInTokenRef(event.id).get();
  return resolveCheckInToken(snap, event.checkInToken);
}
