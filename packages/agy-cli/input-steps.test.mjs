import assert from "node:assert/strict"
import { test } from "node:test"
import { nativeInput } from "./input-steps.mjs"

test("a normal prompt goes directly to the editor; large user steps reconstruct the literal input", () => {
  const direct = "a".repeat(134109)
  assert.deepEqual(nativeInput(direct), { prompt: direct })
  for (const payload of ["123🌺\t数".repeat(48000), "A long line\n".repeat(40000)]) {
    const { prompt, inputSteps } = nativeInput(payload)
    assert.ok(prompt)
    assert.ok(inputSteps.length > 1)
    assert.equal(inputSteps.join(""), payload)
    assert.ok(inputSteps.every(step => Buffer.byteLength(step) < 192000))
  }
})
