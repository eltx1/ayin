import { redirect } from "next/navigation";

import { localizePath } from "@/lib/i18n/routing";
import { getRequestLocale } from "@/lib/i18n/server";

/** The category index lives on the Browse hub. */
export default async function CategoryIndexPage() {
  redirect(localizePath("/browse", await getRequestLocale()));
}
