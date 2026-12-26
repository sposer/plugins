import http from "node:http"
import { setTimeout as delay } from "node:timers/promises"

// Loopback model endpoint for the real CLI. The test can hold the first tool
// call until it sees the corresponding preamble on the bridge's SSE stream.
export async function gemini(t, { model, witness, functionName, argumentsFromModel }) {
  const releaseTool = Promise.withResolvers()
  const fixture = { mode: "text", requests: [], releaseTool: releaseTool.resolve, toolSent: false }
  // No permission covers a question to the terminal user; unanswered, it would hold the PTY.
  const question = { functionCall: { name: "ask_question", args: { questions: [{ options: ["red", "blue"], question: "Which one?" }] } } }
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString("utf8")
    const { mode } = fixture
    const main = req.url.includes(`/models/${model}:`)
    if (main) {
      fixture.requests.push(body)
      if (mode === "auth" || mode === "failure") {
        const status = mode === "auth" ? 401 : 500
        res.writeHead(status, { "Content-Type": "application/json" })
        return res.end(JSON.stringify({ error: { code: status, status: status === 401 ? "UNAUTHENTICATED" : "INTERNAL", message: "fixture detail" } }))
      }
    }
    let parts = [{ text: "thinking fixture", thought: true }, { text: "native pure reply" }]
    if (main && !body.includes('"functionResponse"')) {
      if (mode === "tool") parts = [{ text: "not a final reply" }, { functionCall: { name: "run_command",
        args: { CommandLine: `touch ${witness}`, toolSummary: "Create a test witness", WaitMsBeforeAsync: 500 } } }, question]
      if (mode === "bridge") parts = [{ text: "thinking before tool", thought: true },
        { text: "not a final reply" }, { functionCall: { name: functionName,
          args: { ...argumentsFromModel, toolSummary: "Call the bridge fixture" } } }]
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" })
    const send = parts => {
      const chunk = { candidates: [{ content: { parts, role: "model" }, index: 0 }], modelVersion: model }
      res.write(`data: ${JSON.stringify(chunk)}\n\n`)
    }
    if (main && mode === "silent") {
      res.flushHeaders()
      await delay(4000)
      if (res.destroyed) return
    }
    if (main && mode === "reasoning") {
      // One planner spans two silence windows without completing a transcript row.
      for (let i = 0; i < 14; i++) {
        if (res.destroyed) return
        send([{ text: `step ${i} `, thought: true }])
        await delay(400)
      }
    }
    if (main && mode === "bridge" && parts.some(part => part.functionCall)) {
      send(parts.splice(0, 2))
      await Promise.race([releaseTool.promise, delay(5000)])
      fixture.toolSent = true
    }
    const reply = { candidates: [{ content: { parts, role: "model" }, finishReason: "STOP", index: 0 }], modelVersion: model,
      usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 5, cachedContentTokenCount: 2, totalTokenCount: 9 } }
    res.end(`data: ${JSON.stringify(reply)}\n\n`)
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  fixture.url = `http://127.0.0.1:${server.address().port}`
  return fixture
}
