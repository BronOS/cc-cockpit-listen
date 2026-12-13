---
worth: later
where: lib/search.js (the panel's search across meetings), the meetings folder
added: 2026-12-13
---
# Search across meetings has no index

The panel's search reads every meeting's transcript on each query: about 4.5 ms per hour-long meeting, so past roughly
65 such meetings a search takes over 300 ms (measured 1-1.3 s for 263 in Listen 0.5's QA). Fine for now; a person
who keeps every meeting for a year will feel it.

Idea: a small per-meeting index (folded words → line numbers) written beside the transcript when it is written or
named, read lazily and rebuilt when its transcript's mtime or size changed. Search within one meeting stays as it is.
