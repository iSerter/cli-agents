// Built from char code so no literal ESC byte ever lands in this source file.
const ANSI_ESCAPE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, 'g')

function tryParse(text: string): { ok: boolean; value?: unknown } {
  const trimmed = text.trim()
  if (!trimmed) return { ok: false }
  try {
    return { ok: true, value: JSON.parse(trimmed) }
  } catch {
    return { ok: false }
  }
}

/**
 * `{…}` / `[…]` spans in `text`, largest first. String literals and escapes are
 * honored so braces inside quotes never end a span early, and mixed nesting
 * (`{"a": [1]}`) is tolerated by tracking only the opener the span started
 * with. A span whose closer never arrives runs to the end of the text: it is
 * the one an answer that stopped short leaves behind, and
 * {@link closeUnbalancedSpan} is what gives it a second chance.
 */
function jsonSpans(text: string): string[] {
  const spans: string[] = []
  const pairs: Record<string, string> = { '{': '}', '[': ']' }
  let i = 0
  while (i < text.length) {
    const open = text[i]
    if (open !== '{' && open !== '[') {
      i++
      continue
    }
    const close = pairs[open]
    let depth = 0
    let inString = false
    let escaped = false
    let j = i
    for (; j < text.length; j++) {
      const c = text[j]
      if (inString) {
        if (escaped) escaped = false
        else if (c === '\\') escaped = true
        else if (c === '"') inString = false
        continue
      }
      if (c === '"') inString = true
      else if (c === open) depth++
      else if (c === close) {
        depth--
        if (depth === 0) break
      }
    }
    spans.push(text.slice(i, j + 1))
    // An unbalanced opener consumes the rest; either way move past the scan.
    i = Math.max(j + 1, i + 1)
  }
  return spans.sort((a, b) => b.length - a.length)
}

/**
 * Closes a span whose brackets did not line up — a `}` where the `]` closing
 * an array belongs, or closers the model never got to. Only closers are ever
 * rewritten, never content, so the value can only be as complete as the text
 * that arrived.
 *
 * A span that ends inside a string literal is refused: the model was cut off
 * mid-sentence, and closing that quote would invent the rest of it. The answer
 * must parse once repaired, so a text that is merely prose full of braces still
 * comes back as nothing.
 */
function closeUnbalancedSpan(span: string): unknown {
  let out = ''
  const open: string[] = []
  let inString = false
  let escaped = false
  for (const c of span) {
    if (inString) {
      out += c
      if (escaped) escaped = false
      else if (c === '\\') escaped = true
      else if (c === '"') inString = false
      continue
    }
    if (c === '"') {
      inString = true
      out += c
      continue
    }
    if (c === '{' || c === '[') {
      open.push(c)
      out += c
      continue
    }
    if (c === '}' || c === ']') {
      if (open.length === 0) continue
      // A closer that matches closes its span; one that does not is the model
      // guessing, so close what is actually open and leave its span to be
      // closed in turn.
      const matching = (c === '}' ? '{' : '[') === open[open.length - 1]
      const closed = open.pop()!
      out += matching ? c : closed === '{' ? '}' : ']'
      continue
    }
    out += c
  }
  if (inString) return undefined
  for (let k = open.length - 1; k >= 0; k--) out += open[k] === '{' ? '}' : ']'
  const parsed = tryParse(out)
  return parsed.ok ? parsed.value : undefined
}

/**
 * Pulls a JSON value out of free-form CLI text: strips ANSI escapes, prefers
 * a fenced (` ```json `) block when one exists, then falls back to the
 * largest balanced `{…}` / `[…]` span that parses. When nothing in the text is
 * well-formed JSON, the largest span gets its brackets closed
 * ({@link closeUnbalancedSpan}) — a model that stopped one or two closers short
 * has still answered, and a syntax error there would otherwise cost every
 * repair turn. Returns `undefined` when nothing in the text can be read as
 * JSON.
 *
 * Used when a CLI has no machine-readable output mode (or its structured
 * channel came back empty) but the model still printed the answer as text —
 * e.g. `opencode run` in its default format.
 */
export function extractJsonCandidate(text: string): unknown {
  if (!text || !text.trim()) return undefined
  const clean = text.replace(ANSI_ESCAPE, '')
  const fenced = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(clean)
  const sources = fenced && fenced[1] ? [fenced[1], clean] : [clean]
  for (const src of sources) {
    const direct = tryParse(src)
    if (direct.ok) return direct.value
    const spans = jsonSpans(src)
    for (const span of spans) {
      const parsed = tryParse(span)
      if (parsed.ok) return parsed.value
    }
    for (const span of spans) {
      const repaired = closeUnbalancedSpan(span)
      if (repaired !== undefined) return repaired
    }
  }
  return undefined
}
