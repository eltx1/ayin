import { AYIN_CONTACT_EMAIL, contactMailto } from "@/lib/contact";

/** The public AYIN contact address as a mail link, optionally with a prefilled subject. */
export function ContactEmailLink({ subject }: { subject?: string }) {
  return (
    <a dir="ltr" href={contactMailto(subject)}>
      {AYIN_CONTACT_EMAIL}
    </a>
  );
}
