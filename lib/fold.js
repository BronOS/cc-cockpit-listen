'use strict'
// One fold and one match rule for search, shared by the host (lib/search.js requires this file) and the meeting
// window (the page loads it as a classic script, where it is globalThis.ListenFold), so a line the panel's search
// across meetings finds is the line the window marks. Plain text in, plain data out: nothing here touches the DOM.
//
// Fold: NFD, combining marks stripped, lower case, final sigma as sigma ("Café" composed or decomposed is "cafe";
// "Ё" is "е"; "ΔΡΟΜΟΣ" lowers to a final "ς" as a whole word but to "σ" one letter at a time, so both are "σ"). A line
// matches when every query word is a substring of its folded words or of its shown speaker name; marks are ranges
// of the original words text, so the page can highlight what the person sees.

const MAX_QUERY_WORDS = 20 // a query is at most 200 characters anyway; more words only cost time
const MARK = /\p{M}/gu

/** The folded form of a text. */
function fold(s) {
  return String(s == null ? '' : s)
    .normalize('NFD')
    .replace(MARK, '')
    .toLowerCase()
    .replace(/ς/g, 'σ')
}

/**
 * The folded text and, for each of its characters, the index in `s` of the character it came from: { text, at },
 * with at.length === text.length + 1 and at[text.length] === s.length, so a folded range [a, b) is the original
 * range [at[a], at[b]). Folded one code point at a time, so the mapping is exact.
 */
function foldIndexed(s) {
  s = String(s == null ? '' : s)
  let text = ''
  const at = []
  let i = 0
  for (const ch of s) {
    const f = fold(ch)
    for (let k = 0; k < f.length; k++) at.push(i)
    text += f
    i += ch.length
  }
  at.push(s.length)
  return { text, at }
}

/** The query's words, folded, unique, in order, at most MAX_QUERY_WORDS. */
function queryWords(q) {
  const out = []
  for (const w of fold(q).split(/\s+/)) {
    if (w && !out.includes(w)) out.push(w)
    if (out.length >= MAX_QUERY_WORDS) break
  }
  return out
}

/**
 * Whether a line matches `words` (from queryWords): null when it does not (or there are no words), else the marks
 * in `text`, [[from, to]] sorted and merged (empty when every word was found in the speaker's name only).
 */
function matchText(text, speaker, words) {
  if (!Array.isArray(words) || !words.length) return null
  const { text: ft, at } = foldIndexed(text)
  const fs = fold(speaker)
  const raw = []
  for (const w of words) {
    let found = false
    for (let k = ft.indexOf(w); k >= 0; k = ft.indexOf(w, k + 1)) {
      found = true
      raw.push([at[k], at[k + w.length]])
    }
    if (!found && !fs.includes(w)) return null
  }
  raw.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const out = []
  for (const r of raw) {
    const last = out[out.length - 1]
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1])
    else out.push([r[0], r[1]])
  }
  return out
}

const api = { fold, foldIndexed, queryWords, matchText, MAX_QUERY_WORDS }
if (typeof module === 'object' && module.exports) module.exports = api
else globalThis.ListenFold = api
