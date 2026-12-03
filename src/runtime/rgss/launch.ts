/** Opening an XP/VX/VX Ace game from the app (its page is page.ts). */

export function rgssPageUrl(gameId: string): string {
  return `/rgss/?game=${encodeURIComponent(gameId)}`;
}

/**
 * Whether the game page answers: from the app's offline copy (the service worker keeps it),
 * or else from RPG Player on the PC (an app version from before the offline copy).
 */
export async function pcServesRgss(timeoutMs = 6000): Promise<boolean> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch('/rgss/', { method: 'HEAD', cache: 'no-store', signal: ctl.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
