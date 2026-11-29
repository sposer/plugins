import assert from "node:assert/strict"
import test from "node:test"
import { baseBody, createBridgeKit, readSse } from "./testkit.mjs"

test("bridge request path delivers expanded schemas to MCP tools/list without inventing a ToolSearch schema", async () => {
  let listed
  const kit = await createBridgeKit({ runTui: async (_file, { mcp }) => {
    listed = await kit.control({ token: mcp.token, kind: "list" })
    return { text: "checked tools" }
  } })
  try {

    const res = await kit.request(baseBody({
      tools: [
        { name: "ToolSearch", description: "Custom parameterless tool" },
        {
          name: "cua_action",
          description: "Desktop GUI action",
          input_schema: {
            type: "object",
            $defs: {
              Point: {
                type: "object",
                additionalProperties: false,
                properties: { x: { type: "number" }, y: { type: "number" } },
                required: ["x", "y"],
              },
            },
            oneOf: [
              {
                type: "object",
                additionalProperties: false,
                properties: {
                  method: { const: "move" },
                  params: { $ref: "#/$defs/Point" },
                },
                required: ["method", "params"],
              },
              {
                type: "object",
                additionalProperties: false,
                properties: {
                  method: { const: "capture" },
                  env: { type: "object", additionalProperties: { type: "string" } },
                },
                required: ["method"],
              },
            ],
          },
        },
      ],
    }))
    const parsed = await readSse(res)
    assert.equal(parsed.stopReason, "end_turn")

    const mcpTools = listed?.result?.tools ?? []
    const searchTool = mcpTools.find((t) => t.name === "ToolSearch")
    const cuaTool = mcpTools.find((t) => t.name === "cua_action")

    assert.ok(searchTool, "ToolSearch must be exposed over MCP tools/list")
    assert.deepEqual(searchTool.inputSchema, { type: "object", properties: {} })

    assert.ok(cuaTool, "cua_action must be exposed over MCP tools/list")
    assert.equal(cuaTool.inputSchema.$defs, undefined)
    assert.equal(cuaTool.inputSchema.oneOf, undefined)
    assert.equal(cuaTool.inputSchema.additionalProperties, false)
    assert.deepEqual(cuaTool.inputSchema.required, ["method"])
    assert.deepEqual(cuaTool.inputSchema.properties?.method, { type: "string", enum: ["move", "capture"] })
    assert.deepEqual(cuaTool.inputSchema.properties?.params?.required, ["x", "y"])
    assert.equal(cuaTool.inputSchema.properties?.params?.additionalProperties, false)
    assert.match(cuaTool.inputSchema.properties?.env?.description ?? "", /Additional properties: string/)
  } finally {
    await kit.dispose()
  }
})

test("native run_command leaves AGY's summary optional and restores it for the client", async t => {
  let listed
  const kit = await createBridgeKit({ runTui: async (_file, { mcp }) => {
    listed = await kit.control({ token: mcp.token, kind: "list" })
    await kit.control({ token: mcp.token, kind: "call", name: "run_command", arguments: { CommandLine: "pwd" } })
  } })
  t.after(() => kit.dispose())
  const input_schema = {
    type: "object",
    properties: { CommandLine: { type: "string" }, toolSummary: { type: "string" } },
    required: ["CommandLine", "toolSummary"],
  }
  const reply = await readSse(await kit.request(baseBody({ tools: [{ name: "run_command", input_schema }] })))
  assert.deepEqual(listed.result.tools[0].inputSchema.required, ["CommandLine"])
  assert.equal(reply.stopReason, "tool_use")
  assert.deepEqual(reply.content[0].input, { CommandLine: "pwd", toolSummary: "Run command" })
  assert.deepEqual(input_schema.required, ["CommandLine", "toolSummary"])
})

// AGY drops large tools beyond its customization budget (#1140).
test("native tools/list retains every tool and the constraints in an oversized catalog", async () => {
  let listed
  const kit = await createBridgeKit({ runTui: async (_file, { mcp }) => {
    listed = await kit.control({ token: mcp.token, kind: "list" })
    return { text: "checked nullable enums" }
  } })
  try {
    const prose = (n) => "Controls execution behavior across the workspace. ".repeat(n) + "Examples: run('a'), run('b')."
    const cases = [
      {
        key: "colorScheme",
        schema: {
          description: prose(3),
          anyOf: [{ type: "string", enum: ["light", "dark"] }, { type: "null" }],
        },
        type: ["string", "null"],
        pattern: /Allowed values: "light", "dark", null/,
      },
      {
        key: "untypedMode",
        schema: {
          anyOf: [{ enum: ["auto", "manual"] }, { type: "null" }],
        },
        type: ["string", "null"],
        exact: 'Allowed values: "auto", "manual", null',
      },
      {
        key: "formatCode",
        schema: {
          description: prose(2),
          const: 2,
        },
        type: "integer",
        pattern: /Must equal: 2/,
      },
      {
        key: "target",
        schema: {
          description: prose(2),
          type: ["string", "integer"],
        },
        type: "string",
        pattern: /Accepts types: string \| integer/,
      },
    ]
    const tools = Array.from({ length: 130 }, (_, i) => {
      const c = cases[i % cases.length]
      return {
        name: `oh_tool_${i}`,
        description: prose(4),
        input_schema: {
          type: "object",
          properties: {
            path: { type: "string", description: prose(4) },
            note: { type: "string", description: prose(4) },
            detail: { type: "string", description: prose(4) },
            [c.key]: c.schema,
          },
        },
      }
    })
    const tokens = (list) => list.reduce((n, t) => n + Math.ceil(Buffer.byteLength(JSON.stringify(t), "utf8") / 3), 0)
    const res = await kit.request(baseBody({ tools }))
    await readSse(res)
    const mcpTools = listed?.result?.tools ?? []
    assert.deepEqual(mcpTools.map((t) => t.name), tools.map((t) => t.name))
    assert.ok(tokens(mcpTools) <= 18000, `fits (${tokens(mcpTools)})`)
    for (let i = 0; i < mcpTools.length; i++) {
      const p = mcpTools[i].inputSchema.properties
      const c = cases[i % cases.length]
      assert.equal(p.path.description, undefined, "ordinary long description dropped in lean mode")
      assert.deepEqual(p[c.key].type, c.type)
      if (c.exact) assert.equal(p[c.key].description, c.exact)
      else assert.match(p[c.key].description ?? "", c.pattern)
    }
  } finally {
    await kit.dispose()
  }
})
