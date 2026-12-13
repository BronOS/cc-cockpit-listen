'use strict'
// Search: the one fold and match rule (lib/fold.js) the page and the host share, and the search across meetings.
// Invented stand-ins only (Sam, Lena, Ruth, Tomas).

const test = require('node:test')
const assert = require('node:assert/strict')
const F = require('../lib/fold')

const ACUTE = String.fromCodePoint(0x301) // a combining acute accent: text that arrives already decomposed

test('fold: accents and case folded, marks stripped', { timeout: 5000 }, () => {
  assert.equal(F.fold('Café ÉTÉ'), 'cafe ete')
  assert.equal(F.fold('Ёлка'), 'елка')
  assert.equal(F.fold('Tomás'), 'tomas')
  assert.equal(F.fold('Cafe' + ACUTE), 'cafe')
})

test('fold: indexed fold maps each folded character back into the original text', { timeout: 5000 }, () => {
  const s = 'Re' + ACUTE + 'sumé of Tomás'
  const { text, at } = F.foldIndexed(s)
  assert.equal(text, 'resume of tomas')
  assert.equal(at.length, text.length + 1)
  assert.equal(at[text.length], s.length)
  const k = text.indexOf('tomas')
  assert.equal(s.slice(at[k], at[k + 5]), 'Tomás')
  // "resume" covers the decomposed é too.
  assert.equal(s.slice(at[0], at[6]), 'Re' + ACUTE + 'sumé')
})

test('fold: query words are folded, split on space, unique, capped', { timeout: 5000 }, () => {
  assert.deepEqual(F.queryWords('  Budget  QUOTE budget '), ['budget', 'quote'])
  assert.deepEqual(F.queryWords(''), [])
  assert.deepEqual(F.queryWords('   '), [])
  assert.deepEqual(F.queryWords(null), [])
  assert.equal(F.queryWords(Array.from({ length: 100 }, (_, i) => 'w' + i).join(' ')).length, F.MAX_QUERY_WORDS)
})

test('fold: a line matches when every word is in its words or its speaker name; marks index the words', { timeout: 5000 }, () => {
  const words = 'Did the quote for the café come in?'
  assert.deepEqual(F.matchText(words, 'Ruth', F.queryWords('cafe QUOTE')), [
    [8, 13],
    [22, 26],
  ])
  // A word found only in the speaker's name still counts; it marks nothing in the words.
  assert.deepEqual(F.matchText(words, 'Ruth', F.queryWords('ruth quote')), [[8, 13]])
  assert.deepEqual(F.matchText(words, 'Ruth', F.queryWords('ruth')), [])
  // A substring inside a word counts.
  assert.deepEqual(F.matchText(words, 'Ruth', F.queryWords('quot')), [[8, 12]])
  // One word missing: no match.
  assert.equal(F.matchText(words, 'Ruth', F.queryWords('quote budget')), null)
  // No words: no match (an empty query finds nothing).
  assert.equal(F.matchText(words, 'Ruth', []), null)
  // Overlapping hits merge; every occurrence is marked.
  assert.deepEqual(F.matchText('the theme', '', F.queryWords('the them')), [
    [0, 3],
    [4, 8],
  ])
  // A missing speaker is no speaker.
  assert.deepEqual(F.matchText('Hello Lena', undefined, F.queryWords('lena')), [[6, 10]])
})
