import assert from "node:assert/strict"
import { test } from "node:test"
import { agyRefusal, verifyLinkIn } from "../usage.mjs"

test("agyRefusal: Google turning the account away, never a network failure or agy's own log lines", () => {
  const license = "Error: Eligibility check failed: PERMISSION_DENIED (code 403): You do not have a valid license of this product. ... (#3501). Please log out (/logout) and log back in (/login)."
  const disabled = "PERMISSION_DENIED (code 403): This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product."
  assert.match(agyRefusal(license), /#3501/)
  assert.match(agyRefusal("error: something (#3501)"), /#3501/)
  assert.match(agyRefusal(disabled), /disabled this account's access[\s\S]*Terms of Service[\s\S]*appeal/)
  assert.match(agyRefusal(disabled.replace(" This service", "\nThis service")), /disabled this account's access/)
  assert.match(agyRefusal("Error: Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location."), /not currently available in your location[\s\S]*VPN/)
  for (const other of [
    "",
    "Error: Eligibility check failed: EOF",
    "Error: Eligibility check failed: dial tcp: lookup cloudcode-pa.googleapis.com: no such host",
    "Error: You are not logged into Antigravity.",
    // a background poll agy logged failing, while the command itself failed otherwise
    "E1116 10:34:12.084405     248 errorreport.go:307] Failed to poll ListExperiments: PERMISSION_DENIED (code 403): You do not have a valid license of this product. (#3501)\nError: something else",
    "PERMISSION_DENIED (code 403): Request had invalid credentials.",
    "This service has been disabled in this account for violation of Terms of Service.",
  ]) assert.equal(agyRefusal(other), "", other)
})

// Google's VALIDATION_REQUIRED at agy's eligibility check, in agy 1.5.9's
// words (AuthStatus.EligibilityError, IneligibilityFromResult): the link
// agy prints goes to the user whole, in the words magpie's gateway reads as
// a verification (provider.verifyAdvice, verifyLink), never the VPN advice.
test("agyRefusal: an account Google wants verified gets the link agy printed, or where to verify", () => {
  const link = "https://accounts.google.com/signin/continue?sarp=1&scc=1&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini&plt=AKgnsbv"
  const linked = `Error: Eligibility check failed: Verify your account to continue.\n\nPlease verify your account in your browser to continue:\n${link}\n`
  const said = agyRefusal(linked)
  assert.ok(said.includes(`this Google account needs to be verified: open ${link} in a browser`), said)
  assert.doesNotMatch(said, /VPN/)
  assert.equal(verifyLinkIn(linked.replace(/\n/g, "\r\n")), link)
  for (const bare of [
    "Error: Eligibility check failed: Verification required. Please complete verification in your browser to continue.",
    "Error: Eligibility check failed: Verify your account to continue.",
  ]) {
    const why = agyRefusal(bare)
    assert.match(why, /this Google account needs to be verified: open the Antigravity app, or run `agy` in a terminal/, bare)
    assert.doesNotMatch(why, /https:/)
  }
})

test("verifyLinkIn: Google's validation link from a logged error, validation_link first, https only", () => {
  const body = '{"error":{"code":403,"message":"Verify your account to continue.","status":"PERMISSION_DENIED","details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"VALIDATION_REQUIRED","metadata":{"validation_url":"https://accounts.google.com/signin/continue?sarp=1\\u0026x=2","validation_link":"https://accounts.google.com/v?a=1\\u0026b=2"}}]}}'
  assert.equal(verifyLinkIn(body), "https://accounts.google.com/v?a=1&b=2")
  assert.equal(verifyLinkIn(body.replace(/,"validation_link":"[^"]+"/, "")), "https://accounts.google.com/signin/continue?sarp=1&x=2")
  assert.equal(verifyLinkIn('validation_url: "http://example.com/x"'), "")
  assert.equal(verifyLinkIn("Verification Required"), "")
})
