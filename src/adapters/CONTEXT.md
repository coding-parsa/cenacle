# adapters — pi RPC + HTTP

## Purpose
PiEngine (the only place pi's record shapes live) and the HTTP/SSE server
(REST + static). Everything above this layer speaks domain events only.

## Policies
- pi framing is strict JSONL (LF only); extension UI dialogs are
  auto-answered AND surfaced as notices — never silently blocked.
- Requests correlate by id with timeouts; one prompt frame at a time;
  while streaming, prompts go out as followUp.

## Decisions
- The engine restarts the child with backoff on unexpected exit and
  replays nothing itself — recovery policy lives in ChatService.
