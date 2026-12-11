# core — domain only

## Purpose
ChatSession aggregate, domain events, and the AgentEngine port shapes.
No pi, no HTTP, no process or filesystem knowledge may leak in here.

## Policies
- The transcript follows delivery: user messages enter only when pi emits
  them (message_start), never at send time. Queued messages live in the
  queue snapshot until delivered.
- An engine crash closes in-flight blocks as interrupted; nothing stays
  "running" forever.
