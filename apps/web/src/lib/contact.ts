/**
 * AYIN's public legal, privacy and support contact. Every public policy and help page reads it
 * from here, so changing the address is a one-line edit that cannot miss a page.
 */
export const AYIN_CONTACT_EMAIL = "memoapps2027@gmail.com";

export function contactMailto(subject?: string) {
  return `mailto:${AYIN_CONTACT_EMAIL}${subject ? `?subject=${encodeURIComponent(subject)}` : ""}`;
}
