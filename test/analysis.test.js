'use strict'
// The Claude pass (lib/analysis.js): settings lists, argv, input, validation, the run. A fake `claude` only:
// nothing here runs the real CLI. Invented stand-ins only (Sam, Lena, Ruth, Tomas).

const test = require('node:test')
const assert = require('node:assert/strict')
const AN = require('../lib/analysis')

test('analysis: the model and effort lists are the app\'s own; Sonnet, medium by default', { timeout: 5000 }, () => {
  // The app's lists for a plugin-opened session (cc-cockpit src/shared/session-options.ts): the value becomes the
  // argument of --model / --effort, so only these, never a free string.
  assert.deepEqual(AN.MODELS, ['haiku', 'sonnet', 'opus', 'fable'])
  assert.deepEqual(AN.EFFORTS, ['low', 'medium', 'high', 'xhigh', 'max'])
  assert.deepEqual(AN.DEFAULTS, { autoPrepare: false, model: 'sonnet', effort: 'medium', instructions: '' })
  assert.equal(AN.INSTRUCTIONS_MAX, 4000)
  assert.ok(Object.isFrozen(AN.MODELS) && Object.isFrozen(AN.EFFORTS) && Object.isFrozen(AN.DEFAULTS))
})
