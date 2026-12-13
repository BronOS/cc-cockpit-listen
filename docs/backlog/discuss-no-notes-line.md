---
worth: later
where: lib/prompt.js (the meeting's Discuss text)
added: 2026-12-13
---
# Discuss says "My notes … follow" when there are none

A meeting's Discuss with no notes ends with "My notes on the meeting, if any, follow. Help me decide and plan the
follow-up work." and nothing after it (seen in Oleg's first try of 0.5.0). Say "My notes on the meeting follow." only
when there are notes; with none, keep only the ask.
