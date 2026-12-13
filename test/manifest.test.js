'use strict'
// plugin.json as the app reads it: the fields Listen depends on, the files it names exist, no regex in the schema,
// and the pages load the SDK by a relative URL and their own scripts (no inline script under the panel CSP).

const nodeTest = require('node:test')
const test = (name, fn) => nodeTest(name, { timeout: 10000 }, fn)
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const root = path.join(__dirname, '..')
const m = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8'))

test('identity, entry and the fields the listing shows', () => {
  assert.equal(m.id, 'bronos.listen')
  assert.equal(m.name, 'Listen')
  assert.equal(m.api, 1)
  assert.equal(m.version, JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version)
  assert.equal(m.license, 'MIT')
  assert.equal(m.author, 'Oleg Bronzov')
  assert.ok(fs.existsSync(path.join(root, m.main)))
  assert.match(m.description, /Apple silicon/)
  assert.equal(m.access, undefined, 'ctx.sessions.open needs no access declaration')
  assert.equal(m.services, undefined)
})

test('the panel, the cli entry and the settings', () => {
  const [p] = m.contributes.panels
  assert.deepEqual([p.id, p.title, p.defaultZone], ['listen', 'Listen', 'right'])
  for (const f of [p.entry, p.icon, m.contributes.settings.page.entry]) assert.ok(fs.existsSync(path.join(root, f)), f)
  const [c] = m.contributes.cli
  assert.equal(c.name, 'listen')
  assert.ok(c.summary.length <= 200 && c.usage.length <= 500 && c.usage.startsWith('listen '))
  assert.deepEqual(m.contributes.settings.page.scopes, ['app'])
  const f = m.contributes.settings.project.properties.meetingsFolder
  assert.equal(f.type, 'string')
  assert.equal(f.default, '~/Meetings')
  assert.match(f.description, /git/)
  const rv = m.contributes.settings.project.properties.recogniseVoices
  assert.deepEqual([rv.type, rv.default], ['boolean', false], 'Recognise voices is off until the person turns it on')
  assert.match(rv.description, /voices\.json/)
  assert.match(rv.description, /meetings folder/)
  assert.deepEqual([c.stdin, c.stdinDash], [true, true], 'stdin only for `names ... -`: status and stop never wait on it')
  assert.doesNotMatch(JSON.stringify(m.contributes.settings), /"pattern/, 'no regexes in a schema')
})

test('pages: the SDK by a relative URL, scripts from files, no root-absolute URLs, no HTML built from strings', () => {
  for (const [html, sdk] of [
    ['panels/listen/index.html', '../../__sdk/panel.js'],
    ['settings/index.html', '../__sdk/panel.js'],
  ]) {
    const s = fs.readFileSync(path.join(root, html), 'utf8')
    assert.ok(s.includes(`src="${sdk}"`), html)
    assert.doesNotMatch(s, /<script>(?!<)/, 'no inline script')
    assert.doesNotMatch(s, /(src|href)="\//, 'no root-absolute URL')
    for (const [, src] of s.matchAll(/<script src="([^"]+)"/g)) if (!src.includes('__sdk')) assert.ok(fs.existsSync(path.join(root, path.dirname(html), src)), src)
  }
  for (const js of ['panels/listen/index.js', 'panels/listen/logic.js', 'settings/index.js', 'settings/logic.js']) {
    const s = fs.readFileSync(path.join(root, js), 'utf8')
    assert.doesNotMatch(s, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/, js)
  }
})

test('every page script parses (node --check): the pages are only loaded in the app, so a syntax error would ship', () => {
  const cp = require('node:child_process')
  for (const js of ['panels/listen/index.js', 'panels/listen/logic.js', 'settings/index.js', 'settings/logic.js']) {
    const r = cp.spawnSync(process.execPath, ['--check', path.join(root, js)], { encoding: 'utf8' })
    assert.equal(r.status, 0, js + ': ' + r.stderr)
  }
})

test('manifest: prepare lists', () => {
  // The Claude pass's settings: the app's own model and effort lists (one list to keep in step, the data file's),
  // default Sonnet, medium; off after each meeting until the person turns it on; instructions a text area.
  const AN = require('../lib/analysis')
  const p = m.contributes.settings.project.properties
  assert.deepEqual([p.autoPrepare.type, p.autoPrepare.default], ['boolean', false])
  assert.deepEqual(p.prepareModel.enum, [...AN.MODELS])
  assert.equal(p.prepareModel.default, AN.DEFAULTS.model)
  assert.deepEqual(p.prepareEffort.enum, [...AN.EFFORTS])
  assert.equal(p.prepareEffort.default, AN.DEFAULTS.effort)
  assert.deepEqual([p.prepareInstructions.type, p.prepareInstructions.format, p.prepareInstructions.maxLength], ['string', 'multiline', AN.INSTRUCTIONS_MAX])
  for (const k of ['autoPrepare', 'prepareModel', 'prepareEffort', 'prepareInstructions']) assert.ok(p[k].title && p[k].description, k)
  assert.match(p.prepareInstructions.description, /data|never/i, 'says what the instructions cannot change')
})

test('manifest: the meeting window is a per-view overlay; the texts name 30 samples and no Ask Claude', () => {
  assert.deepEqual(m.overlays, { perView: true }, 'notes on an overlay need perView, and each view plays its own sound')
  assert.match(m.contributes.settings.project.properties.recogniseVoices.description, /at most 30 per person/)
  assert.doesNotMatch(JSON.stringify(m), /Ask Claude|at most 10\b/)
  assert.equal(m.version, '0.5.0', 'the release bumps it, not a task')
})
