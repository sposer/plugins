// Expand JSON Schema constructs that agy's CloudCode Schema translator
// either ignores or drops (`$ref` into `$defs`/`definitions`, `allOf`, `oneOf`,
// object/primitive `anyOf` unions, `const` discriminators, `additionalProperties`
// dictionaries, and boolean schemas), before `sanitizeInputSchema` and
// `ensureGeminiArrayItems` normalize types, RE2 patterns, and untyped arrays.
//
// Nullable unions lower to `type: [X, "null"]` (matching `sanitizeInputSchema`),
// which both agy's local JSON Schema validator and its CloudCode schema
// translator accept for null and non-null values alike.
// Local $ref/allOf/const expansion inspired by
// DylanLIiii/opencode-antigravity-bridge (MIT).
import {
  BOOLEAN_OR_SCHEMA_CHILDREN,
  CONTAINER_MAPS,
  NULL_HINT,
  SCHEMA_ONLY_CHILDREN,
  appendHint,
  isNullType,
  isObject,
  summarizeSchema,
  typeList,
} from "./tool-schema-shape.mjs"
import { SchemaExpansionBudget, resolvePointer } from "./tool-schema-refs.mjs"
import { intersectSchemas, lowerUnionKey, unionPropertySchemas } from "./tool-schema-combinators.mjs"

const ANY_VALUE_HINT = "Accepts any JSON value."
const NO_VALUE_HINT = "No value is allowed by the original schema."

function constConflict(out) {
  if (!Array.isArray(out.enum)) return
  if (!out.enum.includes(out.const)) {
    appendHint(out, `Conflicting const and enum constraints; const is ${JSON.stringify(out.const)}.`)
  }
  delete out.enum
}

// `const` on a leaf. Non-empty strings become a one-value enum; `""`, numbers,
// booleans, objects and arrays keep `const` (sanitizeInputSchema turns it into
// a "Must equal" hint) and get the matching type.
function lowerConst(out) {
  const value = out.const
  if (value === null) {
    delete out.const
    if (isNullType(out.type)) delete out.type
    appendHint(out, NULL_HINT)
    return
  }
  if (typeof value === "string") {
    const types = typeList(out.type)
    if (types && !types.every((t) => t === "string" || t === "null")) return
    // `const` already excludes null, so a nullable string type narrows to string.
    out.type = "string"
    if (!value.length) {
      constConflict(out)
      return
    }
    if (Array.isArray(out.enum) && !out.enum.includes(value)) {
      appendHint(out, `Conflicting const and enum constraints; const is ${JSON.stringify(value)}.`)
    }
    out.enum = [value]
    delete out.const
    return
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    out.type ??= Number.isInteger(value) ? "integer" : "number"
    constConflict(out)
  } else if (typeof value === "boolean") {
    out.type ??= "boolean"
    constConflict(out)
  } else if (Array.isArray(value)) {
    out.type ??= "array"
  } else if (isObject(value)) {
    out.type ??= "object"
  }
}

export function expandToolSchema(root) {
  if (!isObject(root)) return root

  const budget = new SchemaExpansionBudget()

  function visit(schema, inlineDepth, active) {
    budget.enter(inlineDepth)
    if (!isObject(schema)) {
      return budget.recordLeaf({ description: schema === false ? NO_VALUE_HINT : ANY_VALUE_HINT })
    }
    if (active.has(schema)) return budget.limitRecursion(schema)
    if (budget.exceedsDepth(inlineDepth)) return budget.limitExpansion(schema)
    budget.recordNode()
    const nextActive = new Set(active).add(schema)
    const child = (value) => visit(value, inlineDepth, nextActive)

    let out = {}
    for (const [key, value] of Object.entries(schema)) {
      if (key === "$defs" || key === "definitions" || key === "$schema" || key === "$id" ||
          key === "$ref" || key === "allOf") continue
      out[key] = value
    }

    if (out.const !== undefined) lowerConst(out)

    for (const mapKey of CONTAINER_MAPS) {
      if (isObject(out[mapKey])) {
        out[mapKey] = Object.fromEntries(Object.entries(out[mapKey]).map(([k, v]) => [k, child(v)]))
      }
    }
    for (const childKey of BOOLEAN_OR_SCHEMA_CHILDREN) {
      if (isObject(out[childKey])) {
        out[childKey] = child(out[childKey])
      }
    }
    for (const childKey of SCHEMA_ONLY_CHILDREN) {
      if (out[childKey] !== undefined && (isObject(out[childKey]) || typeof out[childKey] === "boolean")) {
        out[childKey] = child(out[childKey])
      }
    }
    if (Array.isArray(out.prefixItems)) {
      out.prefixItems = out.prefixItems.map((item) => child(item))
    }
    if (Array.isArray(out.items)) {
      out.items = out.items.map((item) => child(item))
    } else if (isObject(out.items)) {
      out.items = child(out.items)
    } else if (out.items === false) {
      if (Array.isArray(out.prefixItems) && out.prefixItems.length > 0) {
        // A closed tuple. agy ignores prefixItems, so give it the element
        // union and the tuple length instead of forbidding every element.
        const length = out.prefixItems.length
        out.maxItems = typeof out.maxItems === "number" ? Math.min(out.maxItems, length) : length
        out.items = structuredClone(unionPropertySchemas(out.prefixItems))
      } else {
        out.maxItems = 0
        out.items = { type: "string", description: NO_VALUE_HINT }
      }
    }
    for (const key of ["anyOf", "oneOf"]) {
      if (Array.isArray(out[key])) out[key] = out[key].map((branch) => child(branch))
    }

    if (typeof schema.$ref === "string") {
      const target = resolvePointer(root, schema.$ref)
      if (target !== undefined) {
        out = intersectSchemas([out, budget.expandRef(target, inlineDepth + 1, () => visit(target, inlineDepth + 1, nextActive))])
      } else {
        appendHint(out, `Unresolved schema reference: ${schema.$ref}`)
      }
    }

    if (Array.isArray(schema.allOf) && schema.allOf.length) {
      const branches = schema.allOf.map((branch) =>
        budget.expandInline(branch, inlineDepth + 1, () => visit(branch, inlineDepth + 1, nextActive)),
      )
      out = intersectSchemas([out, ...branches])
    }

    out = lowerUnionKey(out, "oneOf")
    out = lowerUnionKey(out, "anyOf")

    if (out.additionalProperties === true) {
      appendHint(out, "Accepts arbitrary additional key-value properties.")
    } else if (isObject(out.additionalProperties)) {
      appendHint(out, `Additional properties: ${summarizeSchema(out.additionalProperties)}`)
    }
    if (isObject(out.patternProperties) && Object.keys(out.patternProperties).length > 0) {
      const shown = Object.entries(out.patternProperties).slice(0, 6).map(([pat, val]) => `${pat}: ${summarizeSchema(val)}`)
      appendHint(out, `Pattern properties: ${shown.join(", ")}`)
    }

    budget.recordBytes(out)
    return out
  }

  return visit(root, 0, new Set())
}
