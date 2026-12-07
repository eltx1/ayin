import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ContactEmailLink } from "@/components/legal/contact-email-link";
import { AYIN_CONTACT_EMAIL, contactMailto } from "./contact";

const publicContactPages = [
  "src/app/(viewer)/privacy/page.tsx",
  "src/app/(viewer)/terms/page.tsx",
  "src/app/(viewer)/community-guidelines/page.tsx",
  "src/app/(viewer)/copyright/page.tsx",
  "src/app/(viewer)/creator-terms/page.tsx",
  "src/components/privacy/public-safety-help.tsx",
];

describe("public contact address", () => {
  it("is the AYIN contact mailbox", () => {
    expect(AYIN_CONTACT_EMAIL).toBe("memoapps2027@gmail.com");
    expect(contactMailto()).toBe("mailto:memoapps2027@gmail.com");
    expect(contactMailto("AYIN account deletion")).toBe(
      "mailto:memoapps2027@gmail.com?subject=AYIN%20account%20deletion",
    );
  });

  it("renders as a left-to-right mail link, also inside Arabic pages", () => {
    expect(renderToStaticMarkup(<ContactEmailLink subject="AYIN support" />)).toBe(
      '<a dir="ltr" href="mailto:memoapps2027@gmail.com?subject=AYIN%20support">memoapps2027@gmail.com</a>',
    );
  });

  it("is used by every public policy and help page, with no hard-coded address left", () => {
    for (const page of publicContactPages) {
      const source = readFileSync(page, "utf8");
      expect(source, page).toContain("<ContactEmailLink");
      expect(source, page).not.toMatch(/mailto:[^"`$]/u);
      expect(source, page).not.toContain("horusmedia");
    }
  });
});
