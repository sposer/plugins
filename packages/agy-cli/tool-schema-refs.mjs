// Local RFC 6901 JSON Pointer `$ref` resolution, byte estimation, and bounded
// `$ref`/`allOf` inlining state with cycle-free expansion caching.
import { VISITED_OBJECT_KEYS, isObject, structuralFallback } from "./tool-schema-shape.mjs"

// Keywords whose value is a name -> schema map: a pointer may pass through
// them but must not stop on them.
const POINTER_MAP_KEYWORDS = new Set(["properties", "patternProperties", "dependentSchemas", "$defs", "definitions"])

// Only `$ref` and `allOf` inlining is charged; ordinary traversal is free.
const MAX_INLINED_NODES = 8192
const MAX_INLINED_BYTES = 256 * 1024
const MAX_DEPTH = 64

const RECURSIVE_HINT = "Recursive schema; follow the tool's original argument contract."
const LIMIT_HINT = "Schema expansion limit reached; follow the tool's original argument contract."

function scalarBytes(value) {
  if (typeof value === "string") return Buffer.byteLength(value) + 2
  if (typeof value === "number" || typeof value === "boolean") return String(value).length
  return 4
}

function ownBytes(out) {
  let bytes = 2
  for (const [key, value] of Object.entries(out)) {
    if (value === undefined) continue
    bytes += Buffer.byteLength(key) + 4
    if (value === null || typeof value !== "object") {
      bytes += scalarBytes(value)
    } else if (key === "properties" || key === "patternProperties" || key === "dependentSchemas") {
      bytes += 2
      for (const mapKey of Object.keys(value)) bytes += Buffer.byteLength(mapKey) + 4
    } else if (VISITED_OBJECT_KEYS.has(key)) {
      bytes += 2
    } else if (Array.isArray(value) && value.every((item) => item === null || typeof item !== "object")) {
      bytes += 2
      for (const item of value) bytes += scalarBytes(item) + 1
    } else {
      bytes += Buffer.byteLength(JSON.stringify(value))
    }
  }
  return bytes
}

export function resolvePointer(root, ref) {
  if (ref === "#") return root
  if (!ref.startsWith("#/")) return undefined
  let parts
  try {
    parts = decodeURIComponent(ref.slice(2)).split("/")
  } catch {
    return undefined
  }
  let target = root
  let inMap = false
  for (const part of parts) {
    const key = part.replace(/~1/g, "/").replace(/~0/g, "~")
    if ((!isObject(target) && !Array.isArray(target)) || !Object.hasOwn(target, key)) return undefined
    // Inside a map the key is a name (`#/properties/properties` is a schema);
    // at a schema node it is a keyword.
    const entersMap = !inMap && isObject(target) && POINTER_MAP_KEYWORDS.has(key)
    target = target[key]
    inMap = entersMap
  }
  if (inMap) return undefined
  return isObject(target) || typeof target === "boolean" ? target : undefined
}

export class SchemaExpansionBudget {
  // Cycle-free `$ref` targets are expanded once and deep-cloned on reuse.
  #cache = new Map()
  #produced = 0 // schema objects emitted, including cached copies
  #producedBytes = 0 // estimated JSON bytes emitted, including cached copies
  #inlined = 0 // of those, nodes emitted through $ref / allOf expansion
  #inlinedBytes = 0 // of those, bytes emitted through $ref / allOf expansion
  #limits = 0 // recursion / depth / budget fallbacks emitted
  #deepest = 0

  enter(inlineDepth) {
    this.#deepest = Math.max(this.#deepest, inlineDepth)
  }

  exceedsDepth(inlineDepth) {
    return inlineDepth > MAX_DEPTH
  }

  recordNode() {
    this.#produced++
  }

  recordBytes(out) {
    this.#producedBytes += ownBytes(out)
  }

  recordLeaf(out) {
    this.#produced++
    this.#producedBytes += ownBytes(out)
    return out
  }

  #limit(schema, hint) {
    const out = structuralFallback(schema, hint)
    this.#limits++
    return this.recordLeaf(out)
  }

  limitRecursion(schema) {
    return this.#limit(schema, RECURSIVE_HINT)
  }

  limitExpansion(schema) {
    return this.#limit(schema, LIMIT_HINT)
  }

  #measure(inlineDepth, fn) {
    const start = {
      produced: this.#produced,
      producedBytes: this.#producedBytes,
      inlined: this.#inlined,
      inlinedBytes: this.#inlinedBytes,
      limits: this.#limits,
      deepest: this.#deepest,
    }
    this.#deepest = inlineDepth
    const schema = fn()
    const result = {
      schema,
      weight: this.#produced - start.produced,
      bytes: this.#producedBytes - start.producedBytes,
      nested: this.#inlined - start.inlined,
      nestedBytes: this.#inlinedBytes - start.inlinedBytes,
      limited: this.#limits !== start.limits,
      height: this.#deepest - inlineDepth,
    }
    this.#deepest = Math.max(start.deepest, this.#deepest)
    // Charge only what nested expansions have not charged already.
    this.#inlined += Math.max(0, result.weight - result.nested)
    this.#inlinedBytes += Math.max(0, result.bytes - result.nestedBytes)
    return result
  }

  expandRef(target, inlineDepth, expand) {
    if (typeof target === "boolean") return expand()
    if (this.#inlined >= MAX_INLINED_NODES || this.#inlinedBytes >= MAX_INLINED_BYTES) {
      return this.limitExpansion(target)
    }
    const hit = this.#cache.get(target)
    if (hit && inlineDepth + hit.height <= MAX_DEPTH) {
      if (this.#inlined + hit.weight > MAX_INLINED_NODES || this.#inlinedBytes + hit.bytes > MAX_INLINED_BYTES) {
        return this.limitExpansion(target)
      }
      this.#produced += hit.weight
      this.#inlined += hit.weight
      this.#producedBytes += hit.bytes
      this.#inlinedBytes += hit.bytes
      this.#deepest = Math.max(this.#deepest, inlineDepth + hit.height)
      return structuredClone(hit.schema)
    }
    const result = this.#measure(inlineDepth, expand)
    if (!result.limited) {
      this.#cache.set(target, {
        schema: structuredClone(result.schema),
        weight: result.weight,
        bytes: result.bytes,
        height: result.height,
      })
    }
    return result.schema
  }

  expandInline(branch, inlineDepth, expand) {
    if (this.#inlined >= MAX_INLINED_NODES || this.#inlinedBytes >= MAX_INLINED_BYTES) {
      return this.limitExpansion(branch)
    }
    return this.#measure(inlineDepth, expand).schema
  }
}
