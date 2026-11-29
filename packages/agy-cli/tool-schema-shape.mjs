// JSON Schema node inspection, classification, description hints, and
// human-readable summaries shared across the tool-schema expansion modules.

export const NUMBER_BOUNDS = [
  "minimum", "maximum", "minLength", "maxLength",
  "minItems", "maxItems", "minProperties", "maxProperties",
]
export const CONTAINER_MAPS = ["properties", "patternProperties", "dependentSchemas"]
export const BOOLEAN_OR_SCHEMA_CHILDREN = ["additionalProperties", "unevaluatedProperties", "unevaluatedItems"]
export const SCHEMA_ONLY_CHILDREN = ["propertyNames", "contains", "if", "then", "else", "not"]
export const VISITED_OBJECT_KEYS = new Set([
  ...CONTAINER_MAPS,
  ...BOOLEAN_OR_SCHEMA_CHILDREN,
  ...SCHEMA_ONLY_CHILDREN,
  "prefixItems", "items", "anyOf", "oneOf",
])

export const NULL_HINT = "Must be null."

export const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value)

export function appendHint(node, hint) {
  if (!hint) return
  if (typeof node.description === "string" && node.description.trim()) {
    if (!node.description.includes(hint)) node.description = `${node.description} (${hint})`
  } else {
    node.description = hint
  }
}

export function typeList(type) {
  if (typeof type === "string") return [type]
  if (Array.isArray(type)) return type.filter((t) => typeof t === "string")
  return null
}

export function isNullType(type) {
  return type === "null" || (Array.isArray(type) && type.length === 1 && type[0] === "null")
}

export function isNullSchema(schema) {
  if (!isObject(schema)) return false
  if (isNullType(schema.type)) return true
  if (schema.type === undefined && Array.isArray(schema.enum) && schema.enum.length > 0 &&
      schema.enum.every((v) => v === null)) {
    return true
  }
  // A lowered `const: null` leaf (no type, only the null hint).
  return schema.type === undefined && typeof schema.description === "string" &&
    schema.description.includes(NULL_HINT) && schema.properties === undefined &&
    schema.items === undefined && schema.enum === undefined && schema.const === undefined &&
    schema.anyOf === undefined && schema.oneOf === undefined
}

export function declaresArray(schema) {
  if (!isObject(schema)) return false
  return schema.type === "array" || (Array.isArray(schema.type) && schema.type.includes("array"))
}

export function isObjectBranch(schema) {
  if (!isObject(schema)) return false
  if (schema.type === "object") return true
  if (Array.isArray(schema.type) && schema.type.includes("object") &&
      schema.type.every((t) => t === "object" || t === "null")) {
    return true
  }
  if (schema.type !== undefined) return false
  return isObject(schema.properties) || Array.isArray(schema.required) ||
    schema.additionalProperties !== undefined || isObject(schema.patternProperties)
}

function enumPrimitiveType(values) {
  if (!Array.isArray(values) || !values.length) return null
  const types = new Set()
  for (const v of values) {
    if (v === null) continue
    if (typeof v === "string") types.add("string")
    else if (typeof v === "boolean") types.add("boolean")
    else if (typeof v === "number" && Number.isFinite(v)) types.add(Number.isInteger(v) ? "integer" : "number")
    else return null
  }
  if (types.size === 1) return [...types][0]
  if (types.size === 2 && types.has("number") && types.has("integer")) return "number"
  return null
}

export function primitiveTypeOf(schema) {
  if (!isObject(schema)) return null
  const raw = typeof schema.type === "string"
    ? [schema.type]
    : Array.isArray(schema.type)
      ? schema.type.filter((t) => t !== "null")
      : []
  if (raw.length === 1) {
    const t = raw[0]
    return (t === "string" || t === "number" || t === "integer" || t === "boolean") ? t : null
  }
  if (raw.length === 0 && schema.type === undefined && Array.isArray(schema.enum)) {
    return enumPrimitiveType(schema.enum)
  }
  return null
}

// Stand-in for a subtree that is not expanded (recursion, depth or budget):
// keep what kind of value it is, never invent a type it did not declare.
export function structuralFallback(schema, hint) {
  const nullable = isObject(schema) && Array.isArray(schema.type) && schema.type.includes("null")
  const withNull = (t) => nullable ? [t, "null"] : t
  if (isObjectBranch(schema)) return { type: withNull("object"), description: hint }
  if (declaresArray(schema)) return { type: withNull("array"), description: hint }
  const prim = primitiveTypeOf(schema)
  if (prim) return { type: withNull(prim), description: hint }
  return { description: hint }
}

export function summarizeSchema(schema, depth = 0) {
  if (!isObject(schema)) return schema === false ? "never" : "any"
  if (Array.isArray(schema.enum) && schema.enum.length) {
    const shown = schema.enum.slice(0, 12).map((v) => JSON.stringify(v)).join(" | ")
    return schema.enum.length > 12 ? `${shown} | ...` : shown
  }
  if (schema.const !== undefined) return JSON.stringify(schema.const)
  const types = Array.isArray(schema.type) ? schema.type : typeof schema.type === "string" ? [schema.type] : []
  const rawType = types.length ? types.join("|") : undefined
  const nullable = types.includes("null")
  const nonNullTypes = types.filter((t) => t !== "null")
  if ((!rawType || (nonNullTypes.length === 1 && nonNullTypes[0] === "object")) && isObject(schema.properties)) {
    if (depth >= 2) return rawType || "object"
    const req = new Set(Array.isArray(schema.required) ? schema.required : [])
    const entries = Object.entries(schema.properties)
    const shown = entries.slice(0, 8).map(([k, v]) => `${k}${req.has(k) ? "" : "?"}: ${summarizeSchema(v, depth + 1)}`)
    if (entries.length > 8) shown.push("...")
    const body = `{ ${shown.join(", ")} }`
    return nullable ? `${body} | null` : body
  }
  if ((!rawType || rawType === "object") && Array.isArray(schema.required) && schema.required.length) {
    return `{ required: [${schema.required.join(", ")}] }`
  }
  if ((nonNullTypes.length === 1 && nonNullTypes[0] === "array") || (!rawType && isObject(schema.items))) {
    if (depth >= 2 || !isObject(schema.items)) return rawType || "array"
    const body = `array<${summarizeSchema(schema.items, depth + 1)}>`
    return nullable ? `${body} | null` : body
  }
  const combo = Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : null
  if (combo && combo.length) {
    if (depth >= 2) return "union"
    const shown = combo.slice(0, 6).map((b) => summarizeSchema(b, depth + 1)).join(" | ")
    return combo.length > 6 ? `${shown} | ...` : shown
  }
  return rawType || "any"
}
