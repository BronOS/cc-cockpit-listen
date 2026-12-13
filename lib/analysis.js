'use strict'
// The Claude pass (design-window.md §5): topics, a summary, decisions, action items and speaker-name suggestions
// for one meeting, from `claude -p` with no tools, run by the host. This file holds the settings' lists first;
// the run, the prompt and the validator follow.

// The app's own lists for a model and an effort (cc-cockpit's session options): each value becomes the argument of
// --model / --effort, so a setting is one of these, never a free string. Fable is in it: the cost is the person's
// choice. A test keeps the manifest's lists equal to these.
const MODELS = Object.freeze(['haiku', 'sonnet', 'opus', 'fable'])
const EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max'])
const DEFAULTS = Object.freeze({ autoPrepare: false, model: 'sonnet', effort: 'medium', instructions: '' })
const INSTRUCTIONS_MAX = 4000 // characters of the person's free-text instructions

module.exports = { MODELS, EFFORTS, DEFAULTS, INSTRUCTIONS_MAX }
