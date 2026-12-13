// cc-cockpit overlay kit 0.2.1. Copied from kit/src/frame-height.js by scripts/build-kit.mjs; do not edit.
// The Original frame's one script (kit/dist/cc-kit-frame.js, a classic script loaded by the frame document by its exact
// URL; original.mjs explains the walls). It reads no part of the mail: it measures the document's height and posts
// { type: 'cc-kit.frame-height', height } to the page at most once per animation frame, only when the height changed.
// The page takes it only from this frame's window, as a finite number, and clamps it (original-frame.mjs).
//
// It settles. A mail sized by the frame's own height (`calc(3000px - 100vh)`, a min-height media pair) would make the
// frame resize for ever: each report resizes the frame, which changes the document. So a height that returns to one
// already reported in this count stops the reports (a cycle of any length, after one round), and so does the
// MAX_REPORTS-th report (a mail that grows with the frame); on stopping, the frame gets the tallest height measured since the count began (nothing of a
// cycle is cut: the rest is the paper's white).
//
// A new count starts when the frame's width changes (the window, a split pane or the drawer reflowed the mail: the
// script's own reports change only the height, and a mail cannot change the frame's width) and when a folded part is
// opened or closed (new content). Without the width rule a person narrowing and widening the window back would settle
// the frame at the narrow height, and the next narrowing would never be measured.
//
// But a frame's height can change its width: the page's column gains or loses its scrollbar as the frame grows or
// shrinks, so the width flips between two values after the script's own reports. With a mail sized by the frame's own
// height every flip would start a new count, for ever. So a return to the width before the last starts a new count
// only MAX_FLIPS times until a quiet second (no report); a new width always does.
;(() => {
  'use strict'
  const MAX = 20000
  const MAX_REPORTS = 40
  const MAX_FLIPS = 2
  const QUIET_MS = 1000
  let last = -1
  // The heights reported in this count (at most MAX_REPORTS).
  const seen = new Set()
  let peak = 0
  let reports = 0
  let settled = false
  let queued = false
  let width = -1
  let widthBefore = -1
  let flips = 0
  let reportedAt = -Infinity
  const restart = () => {
    seen.clear()
    peak = 0
    reports = 0
    settled = false
  }
  const report = (height) => {
    seen.add(height)
    last = height
    if (height > peak) peak = height
    reports++
    reportedAt = Date.now()
    window.parent.postMessage({ type: 'cc-kit.frame-height', height }, '*')
  }
  // `height`: the one just measured (after a new count it may be the only record of the tallest of a cycle).
  const stop = (height) => {
    settled = true
    const top = Math.max(peak, height)
    if (top > last) report(top)
  }
  const measure = () => {
    queued = false
    if (settled) return
    const root = document.documentElement
    const body = document.body
    if (!root) return
    // The content's own height (the root's box, not the viewport) plus a horizontal scrollbar's height when one shows.
    const bar = Math.max(0, window.innerHeight - root.clientHeight)
    const height = Math.min(MAX, Math.ceil(Math.max(root.getBoundingClientRect().height, body ? body.scrollHeight : 0) + bar))
    if (height === last) return
    // Back to a height already reported: the layout follows the frame's own size.
    if (seen.has(height) || reports >= MAX_REPORTS) return stop(height)
    report(height)
  }
  const later = () => {
    const w = window.innerWidth
    if (w !== width) {
      if (Date.now() - reportedAt >= QUIET_MS) flips = 0
      const flip = w === widthBefore
      if (flip) flips++
      if (width !== -1 && (!flip || flips <= MAX_FLIPS)) restart()
      widthBefore = width
      width = w
    }
    if (queued || settled) return
    queued = true
    window.requestAnimationFrame(measure)
  }
  const watch = new ResizeObserver(later)
  watch.observe(document.documentElement)
  if (document.body) watch.observe(document.body)
  window.addEventListener('resize', later)
  // Pictures loading change the height without always resizing the root first.
  document.addEventListener('load', later, true)
  // A folded part opened or closed: new content, so a new count (a settled frame measures again).
  document.addEventListener(
    'toggle',
    () => {
      restart()
      later()
    },
    true
  )
  window.addEventListener('load', later)
  later()
})()
