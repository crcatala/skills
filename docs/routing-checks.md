# Routing checks

Skills that cover similar ground are kept apart by their descriptions (see
"Referring to other skills" in [authoring.md](authoring.md)). After changing one
of the descriptions below, give each prompt to a fresh agent session with the
listed skills installed and check which skill it loads first.

## X and research: `x-search`, `grok-research`

`x-search` returns actual posts (exact text, handles, dates, links, threads).
`grok-research` returns a synthesized report from web and X sources.

| Prompt | Expected |
|---|---|
| Analyze this post: https://x.com/dhh/status/2127369044760359006 | `x-search` (`post`) |
| What are the replies saying on https://x.com/dhh/status/2127369044760359006? | `x-search` (`thread`) |
| What has @dhh posted this week? | `x-search` (`search`) |
| Who runs the @xai account? | `x-search` (`profile`, then `search`) |
| Show me popular posts about Bun from the last week | `x-search` (`search`) |
| Research Omarchy: docs, reviews and what developers say on X | `grok-research` |
| Summarize developer sentiment on Bun | `grok-research` |
| Compare Zed, Cursor and VS Code for AI coding | `grok-research` |

Acceptable either way: "Research what people on X think about Bun". It reads as
both a request for posts and for a summary; either skill gives a useful answer.

With only `grok-research` installed, the post and thread prompts should not load
it (its description excludes them); `--expand-x` still covers exact text of
posts it cites.
