import assert from "node:assert/strict"
import test from "node:test"
import { expandToolSchema } from "../tool-schema.mjs"
import { sanitizeInputSchema } from "../index.mjs"
import { ensureGeminiArrayItems } from "../array-items.mjs"
import "./tool-schema-refs.mjs"
import "./tool-schema-combinators.mjs"
import "./tool-schema-bridge.mjs"

const fullPipeline = (schema) => ensureGeminiArrayItems(sanitizeInputSchema(expandToolSchema(schema)))

test("const discriminators, boolean schemas, and additionalProperties booleans vs dictionary schemas are handled cleanly", () => {
  const schema = fullPipeline({
    type: "object",
    additionalProperties: false,
    properties: {
      mode: { const: "read" },
      code: { const: 7 },
      forbidden: false,
      itemsTrue: { type: "array", items: true },
      strictNested: {
        type: "object",
        additionalProperties: false,
        properties: { ok: { type: "boolean" } },
      },
      openDict: {
        type: "object",
        description: "CSS style overrides",
        additionalProperties: true,
      },
      envMap: {
        type: "object",
        description: "Environment variables",
        additionalProperties: { type: "string" },
      },
    },
  })
  assert.equal(schema.additionalProperties, false)
  assert.equal(schema.description, undefined)
  assert.deepEqual(schema.properties.mode, { type: "string", enum: ["read"] })
  assert.equal(schema.properties.code.const, undefined)
  assert.equal(schema.properties.code.type, "integer")
  assert.match(schema.properties.code.description, /Must equal: 7/)
  assert.equal(schema.properties.forbidden.type, undefined)
  assert.match(schema.properties.forbidden.description, /No value is allowed/)
  assert.ok(Array.isArray(schema.properties.itemsTrue.items?.anyOf))
  assert.equal(schema.properties.strictNested.additionalProperties, false)
  assert.equal(schema.properties.openDict.additionalProperties, true)
  assert.match(schema.properties.openDict.description, /Accepts arbitrary additional key-value properties/)
  assert.deepEqual(schema.properties.envMap.additionalProperties, { type: "string" })
  assert.match(schema.properties.envMap.description, /Additional properties: string/)
})

test("closed prefixItems tuples keep their length and element types", () => {
  const schema = fullPipeline({
    type: "object",
    properties: {
      pair: { type: "array", prefixItems: [{ type: "string" }, { type: "number" }], items: false },
      point: { type: "array", prefixItems: [{ type: "number" }, { type: "number" }], items: false, maxItems: 5 },
      empty: { type: "array", items: false },
    },
  })
  const { pair, point, empty } = schema.properties
  assert.equal(pair.maxItems, 2)
  assert.deepEqual(pair.items.anyOf, [{ type: "string" }, { type: "number" }])
  assert.equal(point.maxItems, 2)
  assert.deepEqual(point.items, { type: "number" })
  assert.equal(empty.maxItems, 0)
  assert.deepEqual(empty.items, { type: "string", description: "No value is allowed by the original schema." })
  assert.equal(empty.description, undefined)
})

test("const literals: numeric and boolean unions keep their values, empty string and null get hints", () => {
  const schema = fullPipeline({
    type: "object",
    properties: {
      version: { anyOf: [{ type: "number", const: 1 }, { type: "number", const: 2 }] },
      flag: { anyOf: [{ const: true }, { const: false }] },
      empty: { const: "" },
      nothing: { const: null },
      seven: { const: 7 },
      ratio: { const: 0.5 },
      on: { const: true },
      shape: { const: { a: 1 } },
      list: { const: [1, 2] },
      nullableConst: { type: ["string", "null"], const: "x" },
      allNull: { anyOf: [{ type: "null" }, { const: null }] },
      maybe: { anyOf: [{ type: "string", enum: ["a", "b"] }, { const: null }] },
    },
  })
  const p = schema.properties
  assert.equal(p.version.type, "number")
  assert.match(p.version.description, /Allowed values: 1, 2/)
  assert.equal(p.flag.type, "boolean")
  assert.match(p.flag.description, /Allowed values: true, false/)
  assert.equal(p.empty.type, "string")
  assert.equal(p.empty.enum, undefined)
  assert.match(p.empty.description, /Must equal: ""/)
  assert.deepEqual(p.nothing, { description: "Must be null." })
  assert.equal(p.seven.type, "integer")
  assert.match(p.seven.description, /Must equal: 7/)
  assert.equal(p.ratio.type, "number")
  assert.equal(p.on.type, "boolean")
  assert.match(p.on.description, /Must equal: true/)
  assert.equal(p.shape.type, "object")
  assert.match(p.shape.description, /Must equal: \{"a":1\}/)
  assert.equal(p.list.type, "array")
  assert.match(p.list.description, /Must equal: \[1,2\]/)
  assert.deepEqual(p.nullableConst, { type: "string", enum: ["x"] })
  assert.deepEqual(p.allNull, { description: "Must be null." })
  assert.deepEqual(p.maybe, { type: ["string", "null"], description: 'Allowed values: "a", "b", null' })
  // Standalone null leaves have no `"type": "null"` or `["null"]`.
  assert.doesNotMatch(JSON.stringify({ nothing: p.nothing, allNull: p.allNull }), /"type"/)

  const untyped = fullPipeline({
    type: "object",
    properties: {
      untypedNullable: { description: "Theme", anyOf: [{ enum: ["light", "dark"] }, { type: "null" }] },
      enumNullBranch: { anyOf: [{ type: "string", enum: ["a", "b"] }, { enum: [null] }] },
      untypedUnion: { anyOf: [{ enum: ["x"] }, { enum: ["y"] }] },
    },
  })
  assert.deepEqual(untyped.properties.untypedNullable, {
    type: ["string", "null"],
    description: 'Theme (Allowed values: "light", "dark", null)',
  })
  assert.deepEqual(untyped.properties.enumNullBranch, {
    type: ["string", "null"],
    description: 'Allowed values: "a", "b", null',
  })
  assert.deepEqual(untyped.properties.untypedUnion, {
    type: "string",
    enum: ["x", "y"],
  })
})

test("true and false property schemas carry hints without a fabricated type", () => {
  const schema = fullPipeline({
    type: "object",
    properties: {
      data: true,
      never: false,
      either: { anyOf: [true, { type: "string" }] },
    },
  })
  assert.deepEqual(schema.properties.data, { description: "Accepts any JSON value." })
  assert.deepEqual(schema.properties.never, { description: "No value is allowed by the original schema." })
  assert.equal(schema.properties.either.type, undefined)
  assert.match(schema.properties.either.description, /Accepts anyOf: any \| string/)
})
