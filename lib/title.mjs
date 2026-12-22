// Session title helpers for /title: build the request from the current
// conversation and clean the model answer into a short tab title.

export const TITLE_INSTRUCTION =
  "Generate a short title (3 to 6 words) for this conversation. Use the same language as the conversation. Reply with the title only: no quotes, no markdown, no final punctuation."

export function buildTitleMessages(messages) {
  return [...messages, { role: "user", content: TITLE_INSTRUCTION }]
}

export function cleanTitle(raw, maxLength = 60) {
  let text = String(raw ?? "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").trim()
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^```/.test(line))
  text = lines[0] || ""
  text = text.replace(/^title\s*[:\-]\s*/i, "")
  text = text.replace(/^["'`“”‘’*_#~\s]+/, "")
  for (let i = 0; i < 3; i++) {
    text = text.replace(/[.!?,;:]+$/g, "")
    text = text.replace(/["'`“”‘’*_#~\s]+$/u, "")
  }
  text = text.replace(/\s+/g, " ").trim()
  if (text.length > maxLength) text = text.slice(0, maxLength - 1).trimEnd() + "…"
  return text
}
