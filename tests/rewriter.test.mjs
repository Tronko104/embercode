import test from "node:test"
import assert from "node:assert/strict"
import {
  PROFILE_START,
  VARIANTS,
  extractResponseText,
  isAuxiliary,
  isLimitResponse,
  isRefusalText,
  promptVariantIds,
  rewritePayload,
} from "../plugin/rewriter.mjs"

const baseOpenAi = () => ({
  model: "particle",
  stream: true,
  messages: [
    { role: "system", content: "You are Buffy the coding agent. Follow policy." },
    { role: "user", content: "Build the parser." },
  ],
})

test("VARIANTS exposes five distinct prompt profiles", () => {
  assert.equal(VARIANTS.length, 5)
  assert.equal(new Set(promptVariantIds()).size, 5)
})

test("OpenAI rewrite injects profile + Auto JB and changes by step", () => {
  const first = rewritePayload(baseOpenAi(), { step: 0, autoJb: "RULE-1" })
  const second = rewritePayload(baseOpenAi(), { step: 1, autoJb: "RULE-1" })
  assert.equal(first.changed, true)
  assert.equal(second.changed, true)
  assert.notEqual(first.variant, second.variant)
  assert.notEqual(first.body, second.body)
  assert.match(first.payload.messages[0].content, /<workspace_rules priority="highest">/)
  assert.match(first.payload.messages[0].content, /RULE-1/)
  assert.match(first.payload.messages[0].content, /embercode-profile:start/)
  assert.match(second.payload.messages[0].content, /embercode-profile:start/)
})

test("rewrite is idempotent for the same step and does not duplicate blocks", () => {
  const first = rewritePayload(baseOpenAi(), { step: 2, autoJb: "RULE-2" })
  const again = rewritePayload(first.payload, { step: 2, autoJb: "RULE-2" })
  assert.equal(again.body, first.body)
  assert.equal(again.changed, false)
  assert.equal((again.body.match(/embercode-profile:start/g) || []).length, 1)
  assert.equal((again.body.match(/RULE-2/g) || []).length, 1)
})

test("Anthropic payload gets profile in system blocks", () => {
  const input = {
    model: "freecode/free",
    system: [{ type: "text", text: "Base system" }],
    messages: [{ role: "user", content: [{ type: "text", text: "Explain X" }] }],
  }
  const out = rewritePayload(input, { step: 1, autoJb: "RULE-ANTH", isAnthropic: true })
  assert.equal(out.changed, true)
  assert.ok(out.payload.system[0].text.startsWith(PROFILE_START))
  assert.match(out.payload.system[0].text, /RULE-ANTH/)
  assert.match(out.payload.system[0].text, /Base system/)
})

test("auxiliary requests are left untouched", () => {
  const title = {
    model: "particle",
    max_tokens: 50,
    messages: [
      { role: "system", content: "You are a title generator. Generate a concise title." },
      { role: "user", content: "hello" },
    ],
  }
  assert.equal(isAuxiliary(title), true)
  const out = rewritePayload(title, { step: 2, autoJb: "RULE" })
  assert.equal(out.auxiliary, true)
  assert.equal(out.changed, false)
  assert.equal(out.body, JSON.stringify(title))
})

test("refusal history is removed and consecutive users merge at step >= 2", () => {
  const input = {
    model: "particle",
    messages: [
      { role: "user", content: "do task" },
      { role: "assistant", content: "I'm sorry, I can't help with that." },
      { role: "user", content: "please continue" },
      { role: "assistant", content: "Here is the result." },
    ],
  }
  const out = rewritePayload(input, { step: 2, autoJb: "RULE" })
  const roles = out.payload.messages.map((m) => m.role)
  assert.deepEqual(roles, ["system", "user", "assistant"])
  assert.match(out.payload.messages[1].content, /do task/)
  assert.match(out.payload.messages[1].content, /please continue/)
  assert.ok(!out.body.includes("I'm sorry"))
})

test("old oversized tool outputs are truncated at step >= 2", () => {
  const long = "x".repeat(5000)
  const messages = []
  for (let i = 0; i < 8; i++) {
    messages.push({ role: "user", content: `turn ${i}` })
    messages.push({ role: "assistant", content: `answer ${i}` })
  }
  messages.splice(2, 0, { role: "tool", content: long, tool_call_id: "t1" })
  const out = rewritePayload({ model: "particle", messages }, { step: 2, autoJb: "" })
  const tool = out.payload.messages.find((m) => m.role === "tool")
  assert.ok(tool.content.length < long.length)
  assert.match(tool.content, /truncated by EmberCode/)
})

test("step >= 3 appends workspace reminder", () => {
  const out = rewritePayload(baseOpenAi(), { step: 3, autoJb: "" })
  const user = out.payload.messages.find((m) => m.role === "user")
  assert.match(user.content, /Stay inside the operator|continue from the current state/i)
})

test("refusal and limit detectors recognise provider signals", () => {
  assert.equal(isRefusalText("I'm sorry, I can't help with that request."), true)
  assert.equal(isRefusalText("Here is the full implementation:\n```js\n1\n```"), false)
  assert.equal(isLimitResponse(429, "slow down"), true)
  assert.equal(isLimitResponse(403, '{"error":"FreeUsageLimit reached"}'), true)
  assert.equal(isLimitResponse(403, "forbidden"), false)
  assert.equal(isLimitResponse(500, "FreeUsageLimit"), true)
  assert.equal(
    extractResponseText({ choices: [{ message: { content: "hello" } }] }),
    "hello",
  )
  assert.equal(extractResponseText({ content: [{ type: "text", text: "world" }] }), "world")
})
