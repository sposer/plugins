import assert from "node:assert/strict"
import test from "node:test"
import { expandToolSchema } from "../tool-schema.mjs"
import { sanitizeInputSchema } from "../index.mjs"
import { ensureGeminiArrayItems } from "../array-items.mjs"

const fullPipeline = (schema) => ensureGeminiArrayItems(sanitizeInputSchema(expandToolSchema(schema)))

test("allOf combines required fields, intersects bounds and enums, and prunes dangling required keys", () => {
  const schema = fullPipeline({
    allOf: [
      {
        type: "object",
        properties: {
          count: { type: "integer", minimum: 1, maximum: 20 },
          mode: { type: "string", enum: ["read", "write", "admin"] },
        },
        required: ["count"],
      },
      {
        type: "object",
        properties: {
          count: { type: "integer", minimum: 5, maximum: 10 },
          mode: { type: "string", enum: ["write", "admin", "audit"] },
          path: { type: "string" },
        },
        required: ["path", "missing"],
      },
    ],
  })
  assert.equal(schema.allOf, undefined)
  assert.deepEqual(schema.required, ["count", "path"])
  assert.equal(schema.properties.count.minimum, 5)
  assert.equal(schema.properties.count.maximum, 10)
  assert.deepEqual(schema.properties.mode.enum, ["write", "admin"])
})

test("root and nested discriminated object unions lift properties, intersect required, and union method enums", () => {
  const cuaLike = fullPipeline({
    type: "object",
    oneOf: [
      {
        type: "object",
        properties: {
          method: { type: "string", const: "screenshot" },
          params: {
            type: "object",
            properties: { displayId: { type: "number" } },
            additionalProperties: false,
          },
        },
        required: ["method"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: {
          method: { type: "string", const: "click" },
          params: {
            anyOf: [
              {
                type: "object",
                properties: { x: { type: "number" }, y: { type: "number" } },
                required: ["x", "y"],
                additionalProperties: false,
              },
              {
                type: "object",
                properties: { target: { type: "string" } },
                required: ["target"],
                additionalProperties: false,
              },
            ],
          },
        },
        required: ["method", "params"],
        additionalProperties: false,
      },
    ],
  })

  assert.equal(cuaLike.oneOf, undefined)
  assert.equal(cuaLike.anyOf, undefined)
  assert.equal(cuaLike.type, "object")
  assert.equal(cuaLike.additionalProperties, false)
  assert.deepEqual(cuaLike.required, ["method"])
  assert.deepEqual(cuaLike.properties.method, { type: "string", enum: ["screenshot", "click"] })
  assert.equal(cuaLike.properties.params.type, "object")
  assert.deepEqual(Object.keys(cuaLike.properties.params.properties).sort(), ["displayId", "target", "x", "y"])
  assert.equal(cuaLike.properties.params.required, undefined)
  assert.match(cuaLike.description, /Variants:/)
})

test("nullable Pydantic Optional fields and heterogeneous array item unions stay lossless and idempotent", () => {
  const input = {
    type: "object",
    $defs: {
      Filter: {
        type: "object",
        properties: { tag: { type: "string" } },
        required: ["tag"],
      },
    },
    properties: {
      colorScheme: {
        description: "Preferred theme",
        anyOf: [{ type: "string", enum: ["light", "dark"] }, { type: "null" }],
      },
      plainNullable: {
        anyOf: [{ type: "string" }, { type: "null" }],
      },
      filter: {
        description: "Filter spec",
        anyOf: [{ $ref: "#/$defs/Filter" }, { type: "null" }],
      },
      mode: {
        anyOf: [{ type: "string", const: "auto" }, { type: "string" }],
      },
      order: {
        type: "array",
        items: {
          anyOf: [
            { type: "string" },
            {
              type: "object",
              properties: { type: { const: "divider" } },
              required: ["type"],
            },
          ],
        },
      },
    },
  }
  const once = fullPipeline(input)
  const twice = fullPipeline(once)

  assert.deepEqual(once.properties.colorScheme.type, ["string", "null"])
  assert.equal(once.properties.colorScheme.enum, undefined)
  assert.equal(once.properties.colorScheme.description, 'Preferred theme (Allowed values: "light", "dark", null)')
  assert.deepEqual(
    once.properties.colorScheme,
    fullPipeline({ description: "Preferred theme", type: ["string", "null"], enum: ["light", "dark", null] }),
  )

  assert.deepEqual(once.properties.plainNullable, { type: ["string", "null"] })
  assert.deepEqual(once.properties.plainNullable, fullPipeline({ type: ["string", "null"] }))

  assert.deepEqual(once.properties.filter.type, ["object", "null"])
  assert.deepEqual(once.properties.filter.properties, { tag: { type: "string" } })
  assert.deepEqual(once.properties.filter.required, ["tag"])
  assert.deepEqual(
    once.properties.filter,
    fullPipeline({
      description: "Filter spec",
      type: ["object", "null"],
      properties: { tag: { type: "string" } },
      required: ["tag"],
    }),
  )

  assert.equal(once.properties.mode.type, "string")
  assert.equal(once.properties.mode.enum, undefined)
  assert.match(once.properties.mode.description, /Known values include: "auto"/)

  // Heterogeneous string | object items must NOT be forced to type:"string".
  assert.equal(once.properties.order.items.type, undefined)
  assert.ok(Array.isArray(once.properties.order.items.anyOf))
  assert.deepEqual(once.properties.order.items.anyOf[1].properties.type, { type: "string", enum: ["divider"] })
  assert.match(once.properties.order.items.description, /Accepts anyOf: string \| \{ type: "divider" \}/)
  assert.doesNotMatch(JSON.stringify(once), /gemini/i)
  assert.deepEqual(twice, once)
})

test("a 40-variant union over 4 shared $defs expands fully and lifts to the root", () => {
  const $defs = {}
  for (let d = 0; d < 4; d++) {
    $defs[`D${d}`] = {
      type: "object",
      properties: Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`f${d}_${i}`, { type: "string" }])),
    }
  }
  const oneOf = Array.from({ length: 40 }, (_, v) => ({
    type: "object",
    properties: {
      kind: { const: `k${v}` },
      a: { $ref: "#/$defs/D0" },
      b: { $ref: "#/$defs/D1" },
      c: { $ref: "#/$defs/D2" },
      d: { $ref: "#/$defs/D3" },
    },
    required: ["kind"],
  }))
  const schema = fullPipeline({ type: "object", $defs, oneOf })
  const text = JSON.stringify(schema)
  assert.equal(schema.anyOf, undefined)
  assert.equal(schema.oneOf, undefined)
  assert.equal(schema.type, "object")
  assert.deepEqual(schema.required, ["kind"])
  assert.equal(schema.properties.kind.enum.length, 40)
  for (const [key, d] of [["a", 0], ["b", 1], ["c", 2], ["d", 3]]) {
    assert.equal(schema.properties[key].type, "object")
    assert.equal(Object.keys(schema.properties[key].properties).length, 15)
    assert.equal(schema.properties[key].properties[`f${d}_14`].type, "string")
  }
  assert.doesNotMatch(text, /Schema expansion limit|Recursive schema/)
  assert.ok(text.length < 20_000, String(text.length))
})

test("variant hints keep per-variant descriptions and stay under a length cap", () => {
  const $defs = {}
  for (let d = 0; d < 3; d++) {
    $defs[`S${d}`] = {
      type: "object",
      properties: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`long_field_${d}_${i}`, { type: "string" }])),
    }
  }
  const oneOf = Array.from({ length: 25 }, (_, v) => ({
    type: "object",
    description: `Perform   action ${v}\n with a long description that keeps going well past the snippet limit for sure`,
    properties: {
      action: { const: `act_${v}` },
      x: { $ref: "#/$defs/S0" },
      y: { $ref: "#/$defs/S1" },
      z: { $ref: "#/$defs/S2" },
    },
    required: ["action"],
  }))
  const schema = fullPipeline({ type: "object", $defs, oneOf })
  assert.ok(schema.description.length < 2500, String(schema.description.length))
  assert.match(schema.description, /^Variants: \{ action: "act_0", x\?: object/)
  assert.match(schema.description, /\(Perform action 0 with a long description/)
  assert.match(schema.description, /\| \.\.\. \(\+\d+ more\)$/)
  assert.equal(schema.properties.action.enum.length, 25)

  const two = fullPipeline({
    oneOf: [
      { type: "object", description: "Click at coordinates", properties: { method: { const: "click" } } },
      { type: "object", description: "Take a screenshot", properties: { method: { const: "screenshot" } } },
    ],
  })
  assert.match(two.description, /^Variants: \{ method\?: "click" \} \(Click at coordinates\) \| \{ method\?: "screenshot" \} \(Take a screenshot\)$/)
})

test("cross-variant property collisions stay an anyOf with a summary", () => {
  const schema = fullPipeline({
    oneOf: [
      { type: "object", properties: { value: { type: "string" }, ver: { const: 1 } } },
      { type: "object", properties: { value: { type: "number" }, ver: { const: 2 } } },
    ],
  })
  assert.equal(schema.properties.value.type, undefined)
  assert.deepEqual(schema.properties.value.anyOf, [{ type: "string" }, { type: "number" }])
  assert.match(schema.properties.value.description, /Accepts anyOf: string \| number/)
  assert.equal(schema.properties.ver.type, "integer")
  assert.match(schema.properties.ver.description, /Allowed values: 1, 2/)
})

test("allOf narrows number with integer and flags type and enum conflicts", () => {
  const schema = fullPipeline({
    type: "object",
    properties: {
      count: { allOf: [{ type: "number", minimum: 0 }, { type: "integer" }] },
      mixed: { allOf: [{ type: "string" }, { type: "number" }] },
      mode: { allOf: [{ type: "string", enum: ["a"] }, { type: "string", enum: ["b"] }] },
    },
  })
  assert.deepEqual(schema.properties.count, { type: "integer", minimum: 0 })
  assert.equal(schema.properties.mixed.type, "string")
  assert.match(schema.properties.mixed.description, /Conflicting type constraints in allOf: string vs number/)
  assert.equal(schema.properties.mode.enum, undefined)
  assert.match(schema.properties.mode.description, /Conflicting enum constraints in allOf/)
})
