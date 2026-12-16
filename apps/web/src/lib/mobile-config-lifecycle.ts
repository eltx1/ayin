import {
  applyPendingMobileConfig,
  getMobileState,
  initializeMobile,
  mobileConfigurationBusy,
  refreshMobileConfig,
} from "./mobile-runtime";
import { isMobileHost } from "./mobile-bridge";

/** One bounded foreground poller. Fetching is independent of safe activation. */
export function installMobileConfigLifecycle(signal: AbortSignal): () => void {
  const interval = 5 * 60_000;
  let lastAttempt = Date.now();
  // Native startup can reject runtime.configure while media or an upload is active.
  // Normal config refresh requires info, which does not exist until that first handshake.
  let recovering = false;
  let nextRecovery = 0;
  let recoveryDelay = 30_000;
  const check = (resume = false) => {
    if (
      signal.aborted ||
      !isMobileHost() ||
      document.visibilityState !== "visible" ||
      !getMobileState().ready
    )
      return;
    const state = getMobileState();
    if (state.error && !state.info) {
      if (recovering || Date.now() < nextRecovery || mobileConfigurationBusy()) return;
      recovering = true;
      lastAttempt = Date.now();
      void initializeMobile(signal).finally(() => {
        recovering = false;
        nextRecovery = Date.now() + recoveryDelay;
        recoveryDelay = Math.min(interval, recoveryDelay * 2);
      });
      return;
    }
    void applyPendingMobileConfig(signal);
    if (Date.now() - lastAttempt < (resume ? 30_000 : interval)) return;
    lastAttempt = Date.now();
    void refreshMobileConfig(signal);
  };
  const resume = () => check(true);
  const idle = () => {
    if (getMobileState().error && !getMobileState().info) check();
  };
  const timer = setInterval(() => check(), 10_000);
  window.addEventListener("focus", resume);
  window.addEventListener("online", idle);
  for (const name of ["pause", "ended"]) document.addEventListener(name, idle, true);
  document.addEventListener("visibilitychange", resume);
  const stop = () => {
    clearInterval(timer);
    window.removeEventListener("focus", resume);
    window.removeEventListener("online", idle);
    for (const name of ["pause", "ended"]) document.removeEventListener(name, idle, true);
    document.removeEventListener("visibilitychange", resume);
  };
  signal.addEventListener("abort", stop, { once: true });
  return () => {
    signal.removeEventListener("abort", stop);
    stop();
  };
}
