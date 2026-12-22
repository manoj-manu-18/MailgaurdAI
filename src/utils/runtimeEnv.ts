/**
 * Environment detection and iframe-safe browser helpers.
 * Keeps Hosted Chrome OAuth behavior untouched while gracefully handling
 * sandboxed embedded Preview iframe restrictions.
 */

export function isEmbeddedPreview(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.self !== window.top;
  } catch {
    // Accessing window.top across origins throws SecurityError when embedded in an iframe.
    return true;
  }
}

export function getCurrentOrigin(): string {
  if (typeof window === 'undefined') return '';
  return window.location.origin;
}

export function isOriginMismatch(hostedOrigin?: string | null): boolean {
  if (typeof window === 'undefined' || !hostedOrigin) return false;
  try {
    return window.location.origin !== new URL(hostedOrigin).origin;
  } catch {
    return window.location.origin !== hostedOrigin;
  }
}

export async function copyTextSafely(text: string): Promise<boolean> {
  if (typeof window === 'undefined') return false;

  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Sandboxed iframes without clipboard-write permission reject writeText().
    }
  }

  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', 'true');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    textarea.style.pointerEvents = 'none';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}
