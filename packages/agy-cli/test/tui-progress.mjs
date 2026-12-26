import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { plannerProgress } from "../tui-progress.mjs"

test("only a growing active planner after the matched input renews the turn", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-progress-"))
  const brain = path.join(dir, "brain")
  const files = path.join(dir, "conversations")
  const file = path.join(files, "current.db")
  let db
  t.after(async () => {
    db?.close()
    await fs.rm(dir, { recursive: true, force: true })
  })
  await fs.mkdir(files)
  const advanced = plannerProgress(brain, "current", 3, 300_000)
  // A deadline poll must check the latest state even inside the sampling interval.
  const poll = () => advanced(0)
  assert.equal(await poll(), false)
  await assert.rejects(fs.stat(file), { code: "ENOENT" })
  db = new Database(file)
  db.exec("PRAGMA journal_mode = WAL")
  assert.equal(await poll(), false) // no steps table yet
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)")
  const put = (idx, bytes, type = 15, status = 8) =>
    db.run("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, zeroblob(?))", [idx, type, status, bytes])
  put(2, 3000)
  assert.equal(await poll(), false) // prior turn
  put(4, 100)
  assert.equal(await plannerProgress(brain, "current", undefined, 300_000)(0), false)
  assert.equal(await plannerProgress(brain, "other", 3, 300_000)(0), false)
  assert.equal(await advanced(Infinity), false) // no database poll due yet
  assert.equal(await poll(), true)
  assert.equal(await poll(), false)
  put(4, 90)
  assert.equal(await poll(), false)
  put(4, 100)
  assert.equal(await poll(), false)
  put(4, 101)
  assert.equal(await poll(), true)
  put(4, 102, 15, 3)
  assert.equal(await poll(), false) // done
  put(4, 103)
  put(5, 200, 14)
  assert.equal(await poll(), false) // older planner behind another step
  put(6, 20)
  assert.equal(await poll(), true) // next planner has its own high-water mark
  assert.equal(db.query("PRAGMA wal_checkpoint(TRUNCATE)").get().busy, 0)
})

test("streaming decodes only supported planner fields and tolerates unreadable snapshots", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-planner-"))
  await fs.mkdir(path.join(root, "conversations"))
  const db = new Database(path.join(root, "conversations/current.db"))
  t.after(async () => { db.close(); await fs.rm(root, { recursive: true, force: true }) })
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)")
  const poll = plannerProgress(path.join(root, "brain"), "current", 4, 300_000)
  const events = []
  const update = async (idx, format, bytes) => {
    db.run("INSERT OR REPLACE INTO steps VALUES (?, 15, 8, ?, ?)", [idx, format, Buffer.from(bytes)])
    await poll(Infinity, (step, value) => events.push([step, value]))
  }
  // Step.20 { 1: 'x', 3: '想', 8: 'x' } with unrelated metadata.
  const payload = [8, 15, 162, 1, 11, 10, 1, 120, 26, 3, 230, 131, 179, 66, 1, 120]
  await update(4, 0, payload)
  await update(5, 1, payload)
  await update(6, 0, payload.slice(0, -1))
  await update(6, 0, payload)
  await update(6, 0, payload)
  assert.deepEqual(events, [[6, { thinking: "想", text: "x" }]])
})
