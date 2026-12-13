'use strict'
// The Summary card at the top of the transcript: what Claude's pass wrote (summary, decisions, action items, the
// person's own extra sections), or the way to ask for it. A card, not a drawer tab: the kit's drawer starts closed on
// every open, so a Summary there would never be seen. Foldable, and the fold is kept across redraws.
//
// Everything here is Claude's output read back from analysis.json, which came from other people's speech: plain
// text nodes only, and the extra sections through the kit's renderMarkdown (no raw HTML, a picture shows its alt
// text, a link is its words and its address as text, never a live link).
;(function () {
  const mmss = (s) => {
    const t = Math.max(0, Math.floor(Number(s) || 0))
    const h = Math.floor(t / 3600)
    const p = (n) => String(n).padStart(2, '0')
    return h ? h + ':' + p(Math.floor((t % 3600) / 60)) + ':' + p(t % 60) : p(Math.floor(t / 60)) + ':' + p(t % 60)
  }
  const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many || one + 's')

  /**
   * What the card shows: { top: 'running' | 'failed' | null, card: 'none' | 'done' | 'stale' | null }.
   * A draft-only meeting has no pass at all. A run or a failure shows above an earlier result, never instead of it.
   */
  function cardState(kind, prep, read) {
    if (kind === 'draft') return { top: null, card: null }
    const s = prep && prep.state
    const top = s === 'running' ? 'running' : s === 'failed' ? 'failed' : null
    const a = read && read.analysis
    if (a) return { top, card: read.stale ? 'stale' : 'done' }
    return { top, card: top ? null : 'none' }
  }

  /** "Sonnet · medium" from a model id and an effort; '' when unknown. */
  function modelText(prep) {
    const m = prep && typeof prep.model === 'string' ? prep.model : ''
    const e = prep && typeof prep.effort === 'string' ? prep.effort : ''
    const cap = (x) => x.charAt(0).toUpperCase() + x.slice(1)
    return [m && cap(m), e].filter(Boolean).join(' · ')
  }

  /** The line under "Prepare with Claude": what is sent and to which model. */
  function noneText(prep) {
    const chars = prep && Number.isInteger(prep.chars) && prep.chars > 0 ? ' (about ' + (Math.round(prep.chars / 1000) * 1000 || prep.chars).toLocaleString('en-US') + ' characters)' : ''
    const model = modelText(prep)
    return 'Sends this transcript' + chars + ' to Claude' + (model ? ': ' + model : '') + ', with your instructions. Change them in Settings › This Project › Listen.'
  }

  /** An action item's words: "Tomas: Forward the quote, by Friday". who is { label } (drawn with today's name) or { text }. */
  function actionText(item, nameOfLabel) {
    const who = item.who && typeof item.who.label === 'string' ? nameOfLabel(item.who.label) : item.who && typeof item.who.text === 'string' ? item.who.text : ''
    let text = String(item.text || '')
    let due = typeof item.due === 'string' && item.due ? ', ' + item.due : ''
    // The model writes an item as a sentence ("…send the numbers to the team.") and the due as a bare word: the due goes
    // inside the sentence, before its closing marks ("…to the team, Monday."), never after them ("team., Monday").
    const end = due ? /^([\s\S]*?[^.!?…\s])\s*([.!?…]+)\s*$/.exec(text) : null
    if (end) {
      text = end[1]
      due += end[2]
    }
    return (who ? who + ': ' : '') + text + due
  }

  /** The quote "+ Note" gives an item: "07:40 Tomas: Forward the quote". Noted ✓ is a note with exactly this quote. */
  const itemQuote = (t, text) => mmss(t) + ' ' + text

  const droppedCount = (a) => (Array.isArray(a.dropped) ? a.dropped.length : Number.isInteger(a.dropped) ? a.dropped : 0)

  function el(doc, tag, attrs, ...kids) {
    const e = doc.createElement(tag)
    for (const k of Object.keys(attrs || {})) {
      const v = attrs[k]
      if (v === undefined || v === null || v === false) continue
      e.setAttribute(k, v === true ? '' : String(v))
    }
    for (const c of kids) if (c !== null && c !== undefined && c !== false) e.appendChild(typeof c === 'string' ? doc.createTextNode(c) : c)
    return e
  }
  const btn = (doc, label, cls, fn, title) => {
    const b = el(doc, 'button', { type: 'button', class: cls || null, title: title || null }, label)
    b.addEventListener('click', fn)
    return b
  }

  /**
   * The card in root. opts: { doc, kit, root, nameOfLabel(label), on: { seek(t) (go there and play), prepare(),
   * cancel(), note(quote, anchor) } }. render({ kind, prep, analysis: { analysis, stale } | null, notes: [{ quote }] }).
   */
  function create(opts) {
    const doc = opts.doc
    const root = opts.root
    const on = opts.on || {}
    let open = true

    function item(t, line, text, quoted) {
      const quote = itemQuote(t, text)
      const li = el(doc, 'li', {}, btn(doc, mmss(t), 'tl cc-ghost', () => on.seek && on.seek(t), 'Go there and play'), el(doc, 'span', { class: 'tx' }, text))
      if (quoted.has(quote)) li.appendChild(el(doc, 'span', { class: 'noted' }, 'Noted ✓'))
      else li.appendChild(btn(doc, '+ Note', 'add-note cc-ghost', () => on.note && on.note(quote, Number.isInteger(line) ? { t, lineFrom: line, lineTo: line } : { t }), 'Add a note quoting this item: it goes to Claude with Discuss'))
      return li
    }

    function render(s) {
      const st = cardState(s.kind, s.prep, s.analysis)
      const kids = []
      // Another window's pass can only be cancelled there: no Cancel here, which the host would refuse.
      const elsewhere = !!(s.prep && s.prep.elsewhere)
      if (st.top === 'running') kids.push(el(doc, 'div', { class: 'card run', role: 'status' }, el(doc, 'span', { class: 'cc-spinner', 'aria-hidden': 'true' }), el(doc, 'span', { class: 'grow' }, elsewhere ? 'Preparing with Claude in another window… The topics appear here when it is done; cancel it there.' : 'Preparing with Claude… The topics appear here when it is done; the transcript works meanwhile.'), elsewhere ? null : btn(doc, 'Cancel', '', () => on.cancel && on.cancel())))
      if (st.top === 'failed') kids.push(el(doc, 'div', { class: 'banner err', role: 'alert' }, el(doc, 'span', { class: 'grow' }, 'Preparing with Claude failed' + (s.prep && s.prep.message ? ': ' + String(s.prep.message) : '.')), btn(doc, 'Try again', '', () => on.prepare && on.prepare())))
      if (st.card === 'none') kids.push(el(doc, 'div', { class: 'card none' }, el(doc, 'b', {}, 'Topics, a summary and action items by Claude'), el(doc, 'p', { class: 'muted' }, noneText(s.prep)), btn(doc, 'Prepare with Claude', 'cc-primary', () => on.prepare && on.prepare())))
      if (st.card === 'done' || st.card === 'stale') {
        const a = s.analysis.analysis
        const quoted = new Set((s.notes || []).map((n) => n && n.quote))
        const decisions = Array.isArray(a.decisions) ? a.decisions : []
        const actions = Array.isArray(a.actions) ? a.actions : []
        const det = el(doc, 'details', { class: 'card sum' + (st.card === 'stale' ? ' stale' : ''), open: open || null })
        det.addEventListener('toggle', () => {
          open = det.hasAttribute('open')
        })
        det.appendChild(el(doc, 'summary', {}, el(doc, 'b', {}, 'Summary'), el(doc, 'span', { class: 'subtle' }, plural(actions.length, 'action item') + ' · ' + plural(decisions.length, 'decision')), el(doc, 'span', { class: 'grow' }), st.card === 'stale' ? el(doc, 'span', { class: 'chip' }, 'From an earlier transcript') : null))
        const body = el(doc, 'div', { class: 'cb' })
        if (st.card === 'stale') body.appendChild(el(doc, 'div', { class: 'banner' }, el(doc, 'span', { class: 'grow' }, 'From an earlier transcript: Transcribe again changed the lines, so topics and times may be off.'), s.prep && s.prep.state === 'running' ? null : btn(doc, 'Prepare again', '', () => on.prepare && on.prepare())))
        // The summary's paragraphs (blank lines between them) stay separate blocks, never one run of text.
        if (a.summary) for (const para of String(a.summary).split(/\n[ \t]*\n+/).map((x) => x.trim()).filter(Boolean)) body.appendChild(el(doc, 'p', { class: 'sumtext' }, para))
        if (decisions.length) body.appendChild(el(doc, 'h4', {}, 'Decisions')), body.appendChild(el(doc, 'ul', {}, ...decisions.map((d) => item(d.t, d.line, String(d.text || ''), quoted))))
        if (actions.length) body.appendChild(el(doc, 'h4', {}, 'Action items')), body.appendChild(el(doc, 'ul', {}, ...actions.map((x) => item(x.t, x.line, actionText(x, opts.nameOfLabel || ((l) => l)), quoted))))
        for (const x of Array.isArray(a.extra) ? a.extra : []) {
          body.appendChild(el(doc, 'h4', {}, String(x.title || '')))
          const md = el(doc, 'div', { class: 'md' })
          md.appendChild(opts.kit.renderMarkdown(String(x.markdown || ''), doc))
          body.appendChild(md)
        }
        const n = droppedCount(a)
        if (n) body.appendChild(el(doc, 'p', { class: 'subtle small' }, plural(n, 'item') + ' left out: not in the expected shape.'))
        det.appendChild(body)
        kids.push(det)
      }
      root.replaceChildren(...kids)
      root.hidden = !kids.length
    }

    return { render, isOpen: () => open }
  }

  const api = { cardState, modelText, noneText, actionText, itemQuote, create }
  if (typeof module === 'object' && module.exports) module.exports = api
  else globalThis.ListenSummary = api
})()
