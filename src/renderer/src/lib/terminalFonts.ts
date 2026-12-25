/**
 * The terminal faces the Settings picker offers.
 *
 * Bundled rather than named: a select listing fonts that live on a developer's
 * machine is a list of choices that silently do nothing on everyone else's.
 * The four bundled faces are OFL-licensed variable woff2 files in
 * assets/fonts, declared in tokens.css; the platform faces below are there
 * because they are the defaults people already expect on Windows and macOS.
 *
 * `id` is what is stored in `settings.terminalFontFamily`, so it must stay the
 * CSS family name. An empty id means the app's own monospace token.
 */
export interface TerminalFontOption {
  id: string
  /** Shown in the picker. English family names are not translated. */
  label: string
  /** Tells the user whether the face ships with the app or comes from the OS. */
  bundled: boolean
}

export const TERMINAL_FONTS: readonly TerminalFontOption[] = [
  { id: 'Geist Mono', label: 'Geist Mono', bundled: true },
  { id: 'JetBrains Mono', label: 'JetBrains Mono', bundled: true },
  { id: 'Fira Code', label: 'Fira Code', bundled: true },
  { id: 'Cascadia Code', label: 'Cascadia Code', bundled: true },
  { id: 'Source Code Pro', label: 'Source Code Pro', bundled: true },
  { id: 'Consolas', label: 'Consolas', bundled: false },
  { id: 'Menlo', label: 'Menlo', bundled: false },
  { id: 'SF Mono', label: 'SF Mono', bundled: false }
]

/**
 * A CJK fallback after the Latin face so a Chinese prompt, `ls` output or
 * commit message is drawn by a real Simplified face instead of whatever the
 * system picks first. Same order the app's own --font-ui uses.
 */
export const CJK_FALLBACK =
  "'PingFang SC', 'Microsoft YaHei UI', 'Microsoft YaHei', 'Noto Sans CJK SC', 'Noto Sans SC'"

function quote(family: string): string {
  return `'${family.replace(/'/g, "\\'")}'`
}

/**
 * The CSS font-family stack for a stored id, ready for xterm.
 *
 * An empty id (or one this build does not know) resolves to the app's own
 * --font-mono token plus the fallbacks; an unknown id is a value written by a
 * different build or typed into the old free-text field, which is still a
 * valid family name and is kept as the primary so nothing is silently lost.
 */
export function terminalFontStack(id: string | undefined, appMono: string): string {
  const app = appMono.trim() || "monospace"
  const picked = (id ?? '').trim()
  if (!picked) return `${app}, ${CJK_FALLBACK}, monospace`
  // A value saved by an older build's free-text field may already be a CSS
  // stack (`'JetBrains Mono', monospace`). Pass it through as written rather
  // than quoting the whole string into one family name nothing will match.
  const known = TERMINAL_FONTS.some((f) => f.id === picked)
  if (!known && picked.includes(',')) return `${picked}, ${CJK_FALLBACK}`
  return `${quote(picked)}, ${app}, ${CJK_FALLBACK}, monospace`
}

/** The family to wait for in `document.fonts.load`; null for the app default. */
export function fontFamilyToLoad(id: string | undefined): string | null {
  const picked = (id ?? '').trim()
  return picked ? quote(picked) : null
}

/**
 * Which offered option a stored value corresponds to, for the picker.
 *
 * "App default" is the empty string. A legacy free-text value that predates
 * the list is kept as an extra option rather than being silently replaced by
 * "App default" the next time Settings opens — seeing a different font named
 * than the one in use is the bug #35 complained about, inverted.
 */
export function fontOptionFor(id: string | undefined): { id: string; label: string } {
  const picked = (id ?? '').trim()
  if (!picked) return { id: '', label: '' }
  const known = TERMINAL_FONTS.find((f) => f.id === picked)
  return { id: picked, label: known ? known.label : picked }
}
