'use strict'
// The fake DOM the page tests run on is the overlay kit's own (cc-cockpit's kit/test/fake-dom.mjs), copied byte for
// byte so a page test here drives the vendored kit exactly as the kit's own tests do: Range, Selection, CSS custom
// highlights, a recording ccPanel, and every markup write (innerHTML, outerHTML, insertAdjacentHTML,
// document.write) recorded and thrown. Re-copy it with the kit, and change SHA256 in the same change.
const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const FILE = path.join(__dirname, 'helpers', 'kit-fake-dom.mjs')
const SHA256 = '75c75c3605ae8932f1d2c386714434b53eac8e8437f334dc78cfcd1b1b292639' // cc-cockpit kit 0.2.1

test('kit fake DOM: the copied bytes are the pinned ones', () => {
  const sum = crypto.createHash('sha256').update(fs.readFileSync(FILE)).digest('hex')
  assert.equal(sum, SHA256, 'test/helpers/kit-fake-dom.mjs differs from the copy it was pinned at')
})
