import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import {
  classifyHttpError,
  LimitError,
  ProviderError,
  streamChatCompletion,
  streamFallbackCompletion
} from "../lib/provider.mjs"

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler)
    server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }))
  })
}

async function collect(gen) {
  const events = []
  for await (const ev of gen) events.push(ev)
  return events
}

test("classifyHttpError marks 429 and limit bodies as LimitError", () => {
  assert.ok(classifyHttpError(429, "slow down") instanceof LimitError)
  assert.ok(classifyHttpError(400, '{"error":{"message":"FreeUsageLimitError"}}') instanceof LimitError)
  const forbidden = classifyHttpError(403, '{"error":{"message":"nope"}}')
  assert.ok(forbidden instanceof ProviderError)
  assert.equal(forbidden.kind, "provider")
})

test("streamChatCompletion assembles text, tool calls and finish", async () => {
  const { server, url } = await startServer((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write('data: {"choices":[{"delta":{"reasoning_content":"think"}}]}\n')
    res.write('data: {"choices":[{"delta":{"content":"hel"}}]}\n')
    res.write('data: {"choices":[{"delta":{"content":"lo"}}]}\n')
    res.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"read_file","arguments":"{\\"path\\":"}}]}}]}\n')
    res.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"a.txt\\"}"}}]},"finish_reason":"tool_calls"}]}\n')
    res.end("data: [DONE]\n\n")
  })
  try {
    const events = await collect(streamChatCompletion({
      baseURL: `${url}/v1`,
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "function", function: { name: "read_file" } }]
    }))
    const text = events.filter((e) => e.type === "text").map((e) => e.text).join("")
    assert.equal(text, "hello")
    assert.equal(events.find((e) => e.type === "reasoning").text, "think")
    const tools = events.find((e) => e.type === "tool_calls")
    assert.equal(tools.toolCalls[0].name, "read_file")
    assert.equal(tools.toolCalls[0].arguments, '{"path":"a.txt"}')
    assert.equal(events.at(-1).finishReason, "tool_calls")
  } finally {
    server.close()
  }
})

test("streamChatCompletion stops at [DONE] even when the server keeps the connection open", async () => {
  let hold = null
  const { server, url } = await startServer((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n')
    res.write("data: [DONE]\n\n")
    hold = setTimeout(() => res.end(), 15000)
    hold.unref?.()
  })
  let guard = null
  try {
    const result = await Promise.race([
      collect(streamChatCompletion({
        baseURL: `${url}/v1`,
        model: "m",
        messages: [{ role: "user", content: "hi" }]
      })),
      new Promise((_, reject) => {
        guard = setTimeout(() => reject(new Error("stream hung after [DONE]")), 1500)
      })
    ])
    assert.equal(result.filter((e) => e.type === "text").map((e) => e.text).join(""), "ok")
    assert.equal(result.at(-1).finishReason, "stop")
  } finally {
    if (guard) clearTimeout(guard)
    if (hold) clearTimeout(hold)
    server.closeAllConnections?.()
    server.close()
  }
})

test("streamFallbackCompletion streams SSE incrementally", async () => {
  let seenPath = null
  let seenAuth = null
  const { server, url } = await startServer((req, res) => {
    seenPath = req.url
    seenAuth = req.headers.authorization
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write('data: {"choices":[{"delta":{"content":"a"}}]}\n\n')
    setTimeout(() => {
      res.write('data: {"choices":[{"delta":{"content":"b"},"finish_reason":"stop"}]}\n\n')
      res.end("data: [DONE]\n\n")
    }, 20)
  })
  try {
    const events = await collect(streamFallbackCompletion({
      baseURL: `${url}/v1`,
      apiKey: "k",
      model: "fb",
      messages: [{ role: "user", content: "hi" }]
    }))
    assert.equal(seenPath, "/v1/chat/completions")
    assert.equal(seenAuth, "Bearer k")
    assert.equal(events.filter((e) => e.type === "text").map((e) => e.text).join(""), "ab")
    assert.equal(events.at(-1).finishReason, "stop")
  } finally {
    server.close()
  }
})

test("streamFallbackCompletion accepts a plain JSON body", async () => {
  const { server, url } = await startServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ choices: [{ message: { content: "whole", tool_calls: [{ id: "c", function: { name: "grep", arguments: "{}" } }] }, finish_reason: "tool_calls" }] }))
  })
  try {
    const events = await collect(streamFallbackCompletion({
      baseURL: `${url}/v1`,
      model: "fb",
      messages: []
    }))
    assert.equal(events.filter((e) => e.type === "text").map((e) => e.text).join(""), "whole")
    assert.equal(events.find((e) => e.type === "tool_calls").toolCalls[0].name, "grep")
  } finally {
    server.close()
  }
})
