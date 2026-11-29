import assert from "node:assert/strict"
import test from "node:test"
import { expandToolSchema } from "../tool-schema.mjs"
import { sanitizeInputSchema } from "../index.mjs"
import { ensureGeminiArrayItems } from "../array-items.mjs"

const fullPipeline = (schema) => ensureGeminiArrayItems(sanitizeInputSchema(expandToolSchema(schema)))

test("local $ref resolves $defs and definitions with RFC 6901 escapes and preserves sibling overrides", () => {
  const input = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    $defs: {
      "Options/a~b": {
        type: "object",
        description: "Base options",
        default: { path: "." },
        properties: {
          path: { type: "string", pattern: "^[^\\u0000]*$" },
          tags: { type: "array" },
        },
        required: ["path"],
      },
    },
    definitions: { Count: { type: "integer", minimum: 1, default: 2 } },
    properties: {
      options: { $ref: "#/$defs/Options~1a~0b", description: "Search options", default: { path: "/src" } },
      count: { $ref: "#/definitions/Count", maximum: 10, default: 5 },
    },
  }
  const original = structuredClone(input)
  const schema = fullPipeline(input)
  assert.equal(schema.$defs, undefined)
  assert.equal(schema.definitions, undefined)
  assert.equal(schema.$schema, undefined)
  assert.equal(schema.properties.options.type, "object")
  assert.equal(schema.properties.options.properties.path.type, "string")
  assert.equal(schema.properties.options.properties.path.pattern, "^[^\\x{0000}]*$")
  assert.ok(Array.isArray(schema.properties.options.properties.tags.items?.anyOf))
  assert.deepEqual(schema.properties.options.required, ["path"])
  assert.match(schema.properties.options.description, /^Search options \(Base options\)$/)
  assert.deepEqual(schema.properties.options.default, { path: "/src" })
  assert.equal(schema.properties.count.minimum, 1)
  assert.equal(schema.properties.count.maximum, 10)
  assert.equal(schema.properties.count.default, 5)
  assert.deepEqual(input, original)
})

test("recursive and unresolved $ref terminate with explicit hints", () => {
  const schema = fullPipeline({
    type: "object",
    $defs: {
      Node: { type: "object", properties: { next: { $ref: "#/$defs/Node" } } },
    },
    properties: {
      head: { $ref: "#/$defs/Node" },
      remote: { $ref: "https://example.com/schema.json" },
      missing: { $ref: "#/$defs/Unknown" },
    },
  })
  assert.equal(schema.properties.head.type, "object")
  assert.equal(schema.properties.head.properties.next.type, "object")
  assert.equal(schema.properties.head.properties.next.properties, undefined)
  assert.match(schema.properties.head.properties.next.description, /Recursive schema/)
  assert.equal(schema.properties.remote.type, undefined)
  assert.equal(schema.properties.missing.type, undefined)
  assert.match(schema.properties.remote.description, /Unresolved schema reference/)
  assert.match(schema.properties.missing.description, /Unresolved schema reference/)
})

test("reference expansion is bounded for deep and exponentially shared DAGs", () => {
  const $defs = { End: { type: "string" } }
  for (let i = 0; i < 40; i++) {
    $defs[`Node${i}`] = {
      type: "object",
      properties: {
        a: { $ref: i === 39 ? "#/$defs/End" : `#/$defs/Node${i + 1}` },
        b: { $ref: i === 39 ? "#/$defs/End" : `#/$defs/Node${i + 1}` },
      },
    }
  }
  const schema = fullPipeline({ type: "object", $defs, properties: { root: { $ref: "#/$defs/Node0" } } })
  const text = JSON.stringify(schema)
  assert.match(text, /Schema expansion limit/)
  assert.ok(text.length < 300_000, String(text.length))
  assert.equal(schema.properties.root.type, "object")
  // Cut-off subtrees keep their object type instead of becoming strings.
  assert.doesNotMatch(text, /"type":"string","description":"Schema expansion limit/)
  assert.match(text, /"type":"object","description":"Schema expansion limit/)

  const tripleDefs = { End: { type: "string" } }
  for (let i = 0; i < 40; i++) {
    const next = i === 39 ? "#/$defs/End" : `#/$defs/T${i + 1}`
    tripleDefs[`T${i}`] = { type: "object", properties: { a: { $ref: next }, b: { $ref: next }, c: { $ref: next } } }
  }
  const tripleText = JSON.stringify(fullPipeline({ type: "object", $defs: tripleDefs, properties: { root: { $ref: "#/$defs/T0" } } }))
  assert.match(tripleText, /Schema expansion limit/)
  assert.ok(tripleText.length < 300_000, String(tripleText.length))
})

test("ordinary properties never use the expansion budget", () => {
  const properties = Object.fromEntries(Array.from({ length: 2100 }, (_, i) => [`p${i}`, { type: "integer" }]))
  const schema = fullPipeline({ type: "object", properties })
  assert.equal(Object.keys(schema.properties).length, 2100)
  for (const value of Object.values(schema.properties)) assert.deepEqual(value, { type: "integer" })
})

test("shared $ref expansions are separate copies", () => {
  const schema = expandToolSchema({
    type: "object",
    $defs: { P: { type: "object", properties: { x: { type: "number" } } } },
    properties: { a: { $ref: "#/$defs/P" }, b: { $ref: "#/$defs/P" }, c: { $ref: "#/$defs/P" } },
  })
  assert.deepEqual(schema.properties.b, schema.properties.c)
  assert.notEqual(schema.properties.b, schema.properties.c)
  assert.notEqual(schema.properties.b.properties, schema.properties.c.properties)
  schema.properties.b.properties.x.type = "string"
  assert.equal(schema.properties.c.properties.x.type, "number")
})

test("recursive z.lazy trees keep the object type at the cycle and add no string type", () => {
  const schema = fullPipeline({
    type: "object",
    $defs: {
      Node: {
        type: "object",
        properties: {
          name: { type: "string" },
          children: { type: "array", items: { $ref: "#/$defs/Node" } },
        },
        required: ["name"],
      },
    },
    properties: { tree: { $ref: "#/$defs/Node" } },
  })
  const tree = schema.properties.tree
  assert.equal(tree.type, "object")
  assert.deepEqual(tree.required, ["name"])
  assert.equal(tree.properties.children.type, "array")
  assert.equal(tree.properties.children.items.type, "object")
  assert.match(tree.properties.children.items.description, /Recursive schema/)
  assert.doesNotMatch(JSON.stringify(schema), /"type":"string","description":"Recursive/)
})

test("$ref to a schema map or a non-schema value is unresolved", () => {
  const schema = fullPipeline({
    type: "object",
    $defs: { E: { type: "string", enum: ["a"] } },
    properties: {
      map: { $ref: "#/properties" },
      defs: { $ref: "#/$defs" },
      enumList: { $ref: "#/$defs/E/enum" },
      named: { $ref: "#/properties/properties" },
      properties: { type: "boolean" },
      real: { $ref: "#/$defs/E" },
    },
  })
  const p = schema.properties
  for (const key of ["map", "defs", "enumList"]) {
    assert.equal(p[key].type, undefined, key)
    assert.equal(p[key].properties, undefined, key)
    assert.match(p[key].description, /Unresolved schema reference/, key)
  }
  assert.deepEqual(p.named, { type: "boolean" })
  assert.deepEqual(p.real, { type: "string", enum: ["a"] })
})

test("deep plain schemas without $ref or allOf pass through untouched past depth 64", () => {
  let inner = { type: "integer", minimum: 1 }
  for (let i = 70; i >= 0; i--) {
    inner = { type: "object", properties: { [`l${i}`]: inner } }
  }
  const schema = fullPipeline(inner)
  assert.doesNotMatch(JSON.stringify(schema), /Schema expansion limit/)
  let cur = schema
  for (let i = 0; i <= 70; i++) cur = cur.properties[`l${i}`]
  assert.deepEqual(cur, { type: "integer", minimum: 1 })
})

test("linear $ref and allOf chains stop at depth 64 even when node and byte counts are small", () => {
  const $defs = { N70: { type: "string" } }
  for (let i = 0; i < 70; i++) {
    $defs[`N${i}`] = { type: "object", properties: { next: { $ref: `#/$defs/N${i + 1}` } } }
  }
  const refChain = fullPipeline({ type: "object", $defs, properties: { head: { $ref: "#/$defs/N0" } } })
  const refText = JSON.stringify(refChain)
  assert.match(refText, /Schema expansion limit/)
  assert.ok(refText.length < 20_000, String(refText.length))

  let allOfChain = { type: "object", properties: { leaf: { type: "string" } } }
  for (let i = 0; i < 70; i++) allOfChain = { allOf: [allOfChain] }
  const lowered = fullPipeline(allOfChain)
  assert.match(JSON.stringify(lowered), /Schema expansion limit/)
})

test("inlined byte and node budgets independently cap shared $ref amplification", () => {
  const heavyDefs = {
    Heavy: { type: "object", description: "x".repeat(4000), properties: { ok: { type: "boolean" } } },
  }
  const heavyProps = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`h${i}`, { $ref: "#/$defs/Heavy" }]))
  const heavySchema = fullPipeline({ type: "object", $defs: heavyDefs, properties: heavyProps })
  const heavyText = JSON.stringify(heavySchema)
  assert.match(heavyText, /Schema expansion limit/)
  assert.ok(heavyText.length < 280_000, String(heavyText.length))
  assert.equal(heavySchema.properties.h0.properties.ok.type, "boolean")
  assert.equal(heavySchema.properties.h79.properties, undefined)
  assert.equal(heavySchema.properties.h79.type, "object")

  const tinyDefs = { Tiny: { type: "integer" } }
  const tinyProps = Object.fromEntries(Array.from({ length: 8300 }, (_, i) => [`t${i}`, { $ref: "#/$defs/Tiny" }]))
  const tinySchema = fullPipeline({ type: "object", $defs: tinyDefs, properties: tinyProps })
  assert.deepEqual(tinySchema.properties.t0, { type: "integer" })
  assert.equal(tinySchema.properties.t8299.type, "integer")
  assert.match(tinySchema.properties.t8299.description, /Schema expansion limit/)
})

test("recursive nullable $ref preserves [object, null] at the cycle boundary", () => {
  const schema = fullPipeline({
    type: "object",
    $defs: {
      ListNode: {
        type: ["object", "null"],
        properties: { val: { type: "integer" }, next: { $ref: "#/$defs/ListNode" } },
      },
    },
    properties: { head: { $ref: "#/$defs/ListNode" } },
  })
  assert.deepEqual(schema.properties.head.type, ["object", "null"])
  assert.deepEqual(schema.properties.head.properties.next.type, ["object", "null"])
  assert.match(schema.properties.head.properties.next.description, /Recursive schema/)
})
