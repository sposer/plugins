// Combinator lowering for tool schemas: `allOf` intersection and `oneOf`/`anyOf`
// object and primitive union lowering, including recursive property unions and
// length-capped variant hints.
import {
  NULL_HINT,
  NUMBER_BOUNDS,
  appendHint,
  declaresArray,
  isNullSchema,
  isNullType,
  isObject,
  isObjectBranch,
  primitiveTypeOf,
  summarizeSchema,
  typeList,
} from "./tool-schema-shape.mjs"

const MAX_VARIANT_HINT_CHARS = 1600
const MAX_VARIANT_SUMMARY_CHARS = 240
const MAX_VARIANT_DESCRIPTION_CHARS = 80

function clip(text, max) {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > max ? `${flat.slice(0, max - 3).trimEnd()}...` : flat
}

function intersectTypes(a, b) {
  const left = typeList(a)
  const right = typeList(b)
  if (!left || !left.length) return { type: b }
  if (!right || !right.length) return { type: a }
  const common = new Set()
  for (const t of left) {
    if (right.includes(t)) common.add(t)
    else if ((t === "number" && right.includes("integer")) || (t === "integer" && right.includes("number"))) {
      common.add("integer")
    }
  }
  if (!common.size) return { type: a, conflict: true }
  const nonNull = [...common].filter((t) => t !== "null")
  const list = common.has("null") ? [...nonNull, "null"] : nonNull
  return { type: list.length === 1 ? list[0] : list }
}

export function intersectSchemas(schemas) {
  const meaningful = schemas.filter((schema) => isObject(schema) && Object.keys(schema).length)
  if (!meaningful.length) return {}
  if (meaningful.length === 1) return { ...meaningful[0] }
  const out = { ...meaningful[0] }
  const conflicts = []
  for (const schema of meaningful.slice(1)) {
    appendHint(out, schema.description)
    for (const [key, value] of Object.entries(schema)) {
      if (key === "description" || key === "properties" || key === "required" || key === "items" ||
          key === "enum" || key === "type" || NUMBER_BOUNDS.includes(key)) continue
      if (out[key] === undefined) out[key] = value
    }
    if (schema.type !== undefined) {
      const merged = intersectTypes(out.type, schema.type)
      if (merged.conflict) conflicts.push(`${typeList(out.type).join("|")} vs ${typeList(schema.type).join("|")}`)
      out.type = merged.type
    }
  }
  for (const conflict of conflicts) appendHint(out, `Conflicting type constraints in allOf: ${conflict}.`)
  const objects = meaningful.filter((schema) => isObject(schema.properties))
  if (objects.length) {
    const keys = [...new Set(objects.flatMap((schema) => Object.keys(schema.properties)))]
    out.properties = Object.fromEntries(keys.map((key) => [
      key,
      intersectSchemas(objects.filter((schema) => Object.hasOwn(schema.properties, key)).map((schema) => schema.properties[key])),
    ]))
    out.type ??= "object"
  }
  const reqKeys = [...new Set(meaningful.flatMap((schema) => Array.isArray(schema.required) ? schema.required : []))]
  if (reqKeys.length) {
    out.required = reqKeys
    out.type ??= "object"
  }
  const arrays = meaningful.filter((schema) => isObject(schema.items))
  if (arrays.length) {
    out.items = intersectSchemas(arrays.map((schema) => schema.items))
    out.type ??= "array"
  }
  for (const key of NUMBER_BOUNDS) {
    const values = meaningful.map((schema) => schema[key]).filter((v) => typeof v === "number" && Number.isFinite(v))
    if (!values.length) continue
    const lower = key === "minimum" || key.startsWith("min")
    out[key] = (lower ? Math.max : Math.min)(...values)
  }
  const enums = meaningful.filter((schema) => Array.isArray(schema.enum))
  if (enums.length) {
    const first = enums[0].enum
    const common = first.filter((value) => enums.every((schema) => schema.enum.includes(value)))
    if (common.length) {
      out.enum = [...new Set(common)]
    } else {
      delete out.enum
      appendHint(out, "Conflicting enum constraints in allOf.")
    }
  }
  return out
}

function primitiveFamily(nonNull) {
  const types = new Set()
  for (const branch of nonNull) {
    const t = primitiveTypeOf(branch)
    if (!t) return null
    types.add(t)
  }
  if (types.size === 1) return [...types][0]
  if (types.size === 2 && types.has("number") && types.has("integer")) return "number"
  return null
}

function branchLiterals(branch) {
  if (Array.isArray(branch.enum) && branch.enum.length > 0) return branch.enum
  if (branch.const !== undefined && branch.const !== null) return [branch.const]
  return null
}

function unionPrimitiveBranches(nonNull, family, hasNull) {
  const out = { type: hasNull ? [family, "null"] : family }
  const descriptions = [...new Set(
    nonNull.map((b) => typeof b.description === "string" ? b.description.trim() : "").filter(Boolean),
  )]
  if (descriptions.length) out.description = descriptions.slice(0, 3).join("; ")

  // A `const` is a one-value enum. sanitizeInputSchema keeps non-empty string
  // enums and turns numeric, boolean, or null-bearing ones into an "Allowed values" hint.
  const literals = nonNull.map(branchLiterals)
  if (literals.every(Boolean)) {
    const values = [...new Set(literals.flat().filter((v) => v !== null))]
    out.enum = hasNull ? [...values, null] : values
  } else if (literals.some(Boolean)) {
    const known = [...new Set(literals.filter(Boolean).flat())].slice(0, 12).map((v) => JSON.stringify(v)).join(", ")
    appendHint(out, `Known values include: ${known}`)
  }

  for (const key of NUMBER_BOUNDS) {
    if (!nonNull.every((b) => typeof b[key] === "number" && Number.isFinite(b[key]))) continue
    const values = nonNull.map((b) => b[key])
    const lower = key === "minimum" || key.startsWith("min")
    out[key] = (lower ? Math.min : Math.max)(...values)
  }
  const formats = [...new Set(nonNull.map((b) => b.format).filter((f) => typeof f === "string" && f))]
  if (formats.length === 1 && nonNull.every((b) => b.format === formats[0])) out.format = formats[0]
  const patterns = [...new Set(nonNull.map((b) => b.pattern).filter((p) => typeof p === "string" && p))]
  if (patterns.length === 1 && nonNull.every((b) => b.pattern === patterns[0])) out.pattern = patterns[0]

  return out
}

export function unionPropertySchemas(schemas) {
  const meaningful = schemas.filter(isObject)
  if (!meaningful.length) return {}
  if (meaningful.length === 1) return { ...meaningful[0] }
  const nonNull = meaningful.filter((b) => !isNullSchema(b))
  const hasNull = nonNull.length < meaningful.length ||
    meaningful.some((b) => (Array.isArray(b.type) && b.type.includes("null")) || (Array.isArray(b.enum) && b.enum.includes(null)))
  if (!nonNull.length) return { description: NULL_HINT }
  if (nonNull.every(isObjectBranch)) return unionObjectBranches(nonNull, hasNull)
  const family = primitiveFamily(nonNull)
  if (family) return unionPrimitiveBranches(nonNull, family, hasNull)
  return {
    anyOf: meaningful,
    description: `Accepts anyOf: ${meaningful.map((b) => summarizeSchema(b)).join(" | ")}`,
  }
}

function variantsHint(branches) {
  const parts = []
  let length = 0
  for (let i = 0; i < branches.length; i++) {
    const branch = branches[i]
    let part = clip(summarizeSchema(branch, 1), MAX_VARIANT_SUMMARY_CHARS)
    if (typeof branch.description === "string" && branch.description.trim()) {
      part += ` (${clip(branch.description, MAX_VARIANT_DESCRIPTION_CHARS)})`
    }
    if (parts.length && length + part.length + 3 > MAX_VARIANT_HINT_CHARS) {
      parts.push(`... (+${branches.length - i} more)`)
      break
    }
    parts.push(part)
    length += part.length + 3
  }
  return `Variants: ${parts.join(" | ")}`
}

function unionObjectBranches(nonNull, hasNull) {
  const out = { type: hasNull ? ["object", "null"] : "object" }
  if (nonNull.length === 1 && typeof nonNull[0].description === "string" && nonNull[0].description.trim()) {
    out.description = nonNull[0].description
  }
  const propKeys = [...new Set(nonNull.flatMap((b) => isObject(b.properties) ? Object.keys(b.properties) : []))]
  if (propKeys.length) {
    out.properties = Object.fromEntries(propKeys.map((key) => [
      key,
      unionPropertySchemas(
        nonNull.filter((b) => isObject(b.properties) && Object.hasOwn(b.properties, key)).map((b) => b.properties[key]),
      ),
    ]))
  }
  const reqSets = nonNull.map((b) => new Set(Array.isArray(b.required) ? b.required : []))
  const commonReq = [...reqSets[0]].filter((key) => reqSets.every((set) => set.has(key)))
  if (commonReq.length) out.required = commonReq

  if (nonNull.some((b) => b.additionalProperties === true)) {
    out.additionalProperties = true
  } else if (nonNull.some((b) => isObject(b.additionalProperties))) {
    out.additionalProperties = unionPropertySchemas(
      nonNull.filter((b) => isObject(b.additionalProperties)).map((b) => b.additionalProperties),
    )
  } else if (nonNull.every((b) => b.additionalProperties === false)) {
    out.additionalProperties = false
  }

  if (nonNull.length > 1) appendHint(out, variantsHint(nonNull))
  return out
}

export function lowerUnionKey(out, key) {
  const branches = out[key]
  if (!Array.isArray(branches)) return out
  if (!branches.length) {
    delete out[key]
    return out
  }
  const nonNull = branches.filter((b) => !isNullSchema(b))
  const hasNull = nonNull.length < branches.length ||
    branches.some((b) => (Array.isArray(b?.type) && b.type.includes("null")) || (Array.isArray(b?.enum) && b.enum.includes(null)))

  if (!nonNull.length) {
    delete out[key]
    if (isNullType(out.type)) delete out.type
    appendHint(out, NULL_HINT)
    return out
  }

  // Leave array-bearing combinators intact so `ensureGeminiArrayItems` can lift
  // item schemas without narrowing `string | string[]` or `array | null`.
  if (declaresArray(out) || nonNull.some(declaresArray)) {
    if (key === "oneOf") {
      out.anyOf = Array.isArray(out.anyOf) ? [...out.anyOf, ...branches] : branches
      delete out.oneOf
    }
    if (!declaresArray(out)) {
      appendHint(out, `Accepts anyOf: ${branches.map((b) => summarizeSchema(b)).join(" | ")}`)
    }
    return out
  }

  if (nonNull.every(isObjectBranch)) {
    const rest = { ...out }
    delete rest[key]
    return intersectSchemas([rest, unionObjectBranches(nonNull, hasNull)])
  }

  const family = primitiveFamily(nonNull)
  if (family) {
    const rest = { ...out }
    delete rest[key]
    return intersectSchemas([rest, unionPrimitiveBranches(nonNull, family, hasNull)])
  }

  if (key === "oneOf") {
    out.anyOf = Array.isArray(out.anyOf) ? [...out.anyOf, ...branches] : branches
    delete out.oneOf
  }
  appendHint(out, `Accepts anyOf: ${branches.map((b) => summarizeSchema(b)).join(" | ")}`)
  return out
}
