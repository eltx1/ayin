import { stripLocalePrefix } from "./i18n/routing";

// The viewer shell mounts before playback resolves, even for an unavailable
// video. Only the current video's response can enable Watch page placements.
let generalWatch: { pathname: string } | undefined;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

export function allowGeneralWatchPageAds(): () => void {
  const lease = { pathname: window.location.pathname };
  generalWatch = lease;
  notify();
  return () => {
    if (generalWatch !== lease) return;
    generalWatch = undefined;
    notify();
  };
}

export function subscribePageAdSuppression(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("popstate", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("popstate", listener);
  };
}

export function pageAdsSuppressedForLocation(pathname: string, search: string) {
  const route = stripLocalePrefix(pathname);
  if (route === "/kids" || route.startsWith("/kids/")) return true;
  return new URLSearchParams(search).get("kids") === "1";
}

export function pageAdsSuppressed(): boolean {
  const { pathname, search } = window.location;
  if (pageAdsSuppressedForLocation(pathname, search)) return true;
  return stripLocalePrefix(pathname).startsWith("/watch/") && generalWatch?.pathname !== pathname;
}
