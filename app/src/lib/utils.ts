import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"
import { DEFAULT_DESIGN, isDesign, type Design } from "@/shared/design"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

/**
 * Copies text to the clipboard and reports whether it really worked.
 *
 * `navigator.clipboard` only exists in secure contexts (HTTPS or localhost).
 * LiVault is usually opened over plain HTTP via the server IP, where the
 * modern API is undefined, so we fall back to a hidden textarea plus
 * `document.execCommand('copy')`, which still works there when it runs inside
 * a user gesture such as a button click.
 */
export async function copyText(text: string): Promise<boolean> {
  if (window.isSecureContext && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // fall through to the legacy path (permission denied, focus lost, ...)
    }
  }

  const textarea = document.createElement("textarea")
  textarea.value = text
  textarea.setAttribute("readonly", "")
  textarea.style.position = "fixed"
  textarea.style.top = "0"
  textarea.style.left = "-9999px"
  textarea.style.opacity = "0"
  document.body.appendChild(textarea)
  const previousFocus = document.activeElement as HTMLElement | null
  try {
    textarea.focus()
    textarea.select()
    textarea.setSelectionRange(0, text.length)
    return document.execCommand("copy")
  } catch {
    return false
  } finally {
    document.body.removeChild(textarea)
    previousFocus?.focus?.()
  }
}

const DESIGN_KEY = "design"

export function storedDesign(): Design {
  const value = localStorage.getItem(DESIGN_KEY)
  return isDesign(value) ? value : DEFAULT_DESIGN
}

export function storeDesign(design: Design): void {
  localStorage.setItem(DESIGN_KEY, design)
}

/** The server stores UTC without a zone ("2026-12-23 00:25:41"); the browser would read that as local time. */
export function parseServerTime(value: string): Date {
  return new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? `${value.replace(' ', 'T')}Z` : value);
}

export const formatServerTime = (value: string): string => parseServerTime(value).toLocaleString('de-DE');
