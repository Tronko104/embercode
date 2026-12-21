export function stripAnsi(text) {
  return String(text).replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
}

export function visibleLength(text) {
  return stripAnsi(text).length
}

export function wrapText(text, width) {
  const w = Math.max(20, width)
  const out = []
  for (const rawLine of String(text ?? "").split("\n")) {
    if (rawLine.length <= w) {
      out.push(rawLine)
      continue
    }
    let line = ""
    for (const word of rawLine.split(" ")) {
      if (word.length > w) {
        if (line) out.push(line)
        line = ""
        let rest = word
        while (rest.length > w) {
          out.push(rest.slice(0, w))
          rest = rest.slice(w)
        }
        line = rest
        continue
      }
      if (!line) line = word
      else if (line.length + 1 + word.length <= w) line += " " + word
      else {
        out.push(line)
        line = word
      }
    }
    out.push(line)
  }
  return out
}

export function styleLine(line, base = {}) {
  const { dim = false, bold = false, cyan = false, yellow = false, red = false, green = false } = base
  let text = line
  let codes = ""
  if (bold) codes += "1;"
  if (dim) codes += "2;"
  if (cyan) codes += "36;"
  if (yellow) codes += "33;"
  if (red) codes += "31;"
  if (green) codes += "32;"
  // colour inline code and bold text within the line
  text = text.replace(/`([^`]+)`/g, (_, code) => `\x1b[36m${code}\x1b[0m`)
  text = text.replace(/\*\*([^*]+)\*\*/g, (_, b) => `\x1b[1m${b}\x1b[0m`)
  if (codes) return `\x1b[${codes}m${text}\x1b[0m`
  return text
}

export function markdownToLines(text, width, { dim = false } = {}) {
  const lines = []
  let inCode = false
  for (const raw of String(text ?? "").split("\n")) {
    const trimmed = raw.trim()
    if (/^```/.test(trimmed)) {
      inCode = !inCode
      lines.push({ text: "─".repeat(Math.min(width, 40)), style: { dim: true } })
      continue
    }
    if (inCode) {
      for (const piece of wrapText(raw, Math.max(10, width - 2))) {
        lines.push({ text: piece, style: { dim: true, cyan: true } })
      }
      continue
    }
    if (trimmed.startsWith("### ")) {
      for (const piece of wrapText(trimmed.slice(4), width)) lines.push({ text: piece, style: { bold: true } })
    } else if (trimmed.startsWith("## ") || trimmed.startsWith("# ")) {
      for (const piece of wrapText(trimmed.replace(/^#+\s*/, ""), width)) lines.push({ text: piece, style: { bold: true } })
    } else if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
      const wrapped = wrapText(trimmed.slice(2), Math.max(10, width - 2))
      wrapped.forEach((piece, i) => lines.push({ text: (i === 0 ? "• " : "  ") + piece, style: dim ? { dim: true } : {} }))
    } else {
      for (const piece of wrapText(raw, width)) lines.push({ text: piece, style: dim ? { dim: true } : {} })
    }
  }
  return lines
}
