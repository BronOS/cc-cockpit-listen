'use strict'
// The vendored overlay kit (kit/) is the pinned version's bytes: every file SHA256SUMS names hashes to its sum,
// and the version is the one this plugin was written against. Re-vendoring a newer kit means copying cc-cockpit's
// kit/ (dist, host, VERSION, SHA256SUMS) here and changing PINNED in the same change. dist/cc-kit-frame.js comes
// with it (SHA256SUMS names it, so it stays byte for byte) although Listen has no Original frame to load it in.
const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const KIT = path.join(__dirname, '..', 'kit')
const PINNED = '0.2.1'
const FILES = ['dist/cc-kit.css', 'dist/cc-kit.js', 'dist/cc-kit-frame.js', 'host/shared-page.js', 'VERSION']

test('kit: VERSION is the pinned one', () => {
  assert.equal(fs.readFileSync(path.join(KIT, 'VERSION'), 'utf8').trim(), PINNED)
})

test('kit: every vendored file matches SHA256SUMS, and SHA256SUMS names all of them', () => {
  const lines = fs.readFileSync(path.join(KIT, 'SHA256SUMS'), 'utf8').trim().split('\n')
  const sums = new Map(
    lines.map((l) => {
      const m = /^([0-9a-f]{64}) {2}(\S+)$/.exec(l)
      assert.ok(m, `bad SHA256SUMS line: ${l}`)
      return [m[2], m[1]]
    })
  )
  assert.deepEqual([...sums.keys()].sort(), [...FILES].sort())
  for (const rel of FILES) {
    const hash = crypto.createHash('sha256').update(fs.readFileSync(path.join(KIT, rel))).digest('hex')
    assert.equal(hash, sums.get(rel), `kit/${rel} differs from its pinned bytes`)
  }
})
