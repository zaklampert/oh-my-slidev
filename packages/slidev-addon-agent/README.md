# Slidev Addon Agent

This package owns the presenter-sidebar addon for the deck agent.

It is intentionally separate from the in-deck editor addon so manual editing and agent-driven editing can evolve independently.

The Hub backend hosts the reusable agent runtime in-process and exposes `/api/agent/*` endpoints that this addon targets from presenter mode.
