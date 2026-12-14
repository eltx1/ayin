/** Only a gesture-policy rejection warrants a muted retry. In particular,
 * AbortError from pause(), a source swap or teardown is never a play request. */
export async function playWithAutoplayFallback(
  video: HTMLVideoElement,
  current: () => boolean,
): Promise<boolean> {
  if (!current()) return false;
  try {
    await video.play();
    return true;
  } catch (error) {
    if (
      (error as { name?: string } | null)?.name !== "NotAllowedError" ||
      !current() ||
      video.muted ||
      video.ended ||
      video.error
    )
      return false;
    video.muted = true;
    try {
      await video.play();
      return true;
    } catch {
      if (current()) video.muted = false;
      // The ordinary play control stays available for a direct user gesture.
      return false;
    }
  }
}

/** Watch only interrupted playback. A 'stalled' event with buffered video,
 * a background tab, and a deliberately paused film must never cause a reload. */
export function monitorVodStalls(
  video: HTMLVideoElement,
  signal: AbortSignal,
  recover: () => void,
  onPersistentStall?: () => void,
) {
  let timer: number | undefined;
  let attempted = false;
  const clear = () => {
    window.clearTimeout(timer);
    timer = undefined;
  };
  const waiting = () => {
    if (signal.aborted || timer !== undefined || video.paused || video.ended || video.error) return;
    const before = video.currentTime;
    timer = window.setTimeout(() => {
      timer = undefined;
      if (
        signal.aborted ||
        video.paused ||
        video.ended ||
        video.error ||
        document.visibilityState === "hidden" ||
        video.dataset.ayinAdContentIntent ||
        video.readyState >= 3
      )
        return;
      if (Math.abs(video.currentTime - before) > 0.1) {
        waiting();
        return;
      }
      // One automatic recovery per source. After that the user controls retries.
      if (!attempted) {
        attempted = true;
        recover();
      } else onPersistentStall?.();
    }, 12_000);
  };
  for (const event of ["play", "waiting", "stalled"])
    video.addEventListener(event, waiting, { signal });
  for (const event of ["playing", "ended", "pause", "error", "emptied"])
    video.addEventListener(event, clear, { signal });
  signal.addEventListener("abort", clear, { once: true });
}
