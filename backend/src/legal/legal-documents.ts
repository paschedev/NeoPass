import { LegalDocument } from '@prisma/client';

// The version in force of each legal text; frontend/src/utils/legal.ts shows
// the same ones. A substantive change is a new version that new accounts
// accept; existing accounts were taken as accepting version 1. Version 2 of
// the organizer terms (Mercado Pago's fee split in halves) and version 2 of
// the terms with version 3 of the organizer terms (withdrawal up to 24 hours
// before the event, Disp. 954/2025) didn't ask existing accounts to accept
// them again.
export const CURRENT_LEGAL_VERSIONS: Record<LegalDocument, number> = {
  TERMS: 2,
  PRIVACY: 1,
  ORGANIZER_TERMS: 3,
};

// What a sign-up may send: the version in force and, while a new one goes
// out, also the one before it, so a form loaded before the release still
// signs up. Each account records the version it was shown, never one it
// didn't see. Once the release is out, only the version in force.
export const ACCEPTED_LEGAL_VERSIONS: Record<LegalDocument, number[]> = {
  TERMS: [2],
  PRIVACY: [1],
  ORGANIZER_TERMS: [3],
};

export interface AcceptedLegalVersions {
  termsVersion: number;
  privacyVersion: number;
  organizerTermsVersion?: number;
}

// What each account accepts when it signs up: an organizer also buys.
export function legalDocumentsFor(role: string): LegalDocument[] {
  return role === 'ORGANIZER'
    ? ['TERMS', 'PRIVACY', 'ORGANIZER_TERMS']
    : ['TERMS', 'PRIVACY'];
}

// The acceptance rows of a new account, with the versions it sent (the DTO
// already let only accepted ones in).
export function legalAcceptancesFor(
  role: string,
  accepted: AcceptedLegalVersions,
) {
  const sent: Record<LegalDocument, number | undefined> = {
    TERMS: accepted.termsVersion,
    PRIVACY: accepted.privacyVersion,
    ORGANIZER_TERMS: accepted.organizerTermsVersion,
  };
  return legalDocumentsFor(role).map((document) => {
    const version = sent[document];
    if (version === undefined) {
      throw new Error(`Missing the accepted version of ${document}`);
    }
    return { document, version };
  });
}
