# Routing checks

Skills that cover similar ground are kept apart by their descriptions (see
"Referring to other skills" in [authoring.md](authoring.md)). After changing one
of the descriptions below, give each prompt to a fresh agent session with the
listed skills installed and check which skill it loads first.

## X and research: `x-search`, `grok-research`

`x-search` returns actual posts (post text, handles, dates, links, threads).
`grok-research` returns a synthesized report from web and X sources.

Example post and account: the first post on the platform
(`https://x.com/jack/status/20`) and an institutional account (`@NASA`), chosen
because they are neutral and unlikely to disappear. Keep examples like that.

| Prompt | Expected |
|---|---|
| Analyze this post: https://x.com/jack/status/20 | `x-search` (`post`) |
| What are the replies saying on https://x.com/jack/status/20? | `x-search` (`thread`) |
| What has @NASA posted this week? | `x-search` (`search`) |
| Who runs the @NASA account? | `x-search` (`profile`, then `search`) |
| Show me popular posts about SQLite from the last week | `x-search` (`search`) |
| Research SQLite: docs, reviews and what developers say on X | `grok-research` |
| Summarize developer sentiment on SQLite | `grok-research` |
| Compare three code editors for AI-assisted coding | `grok-research` |

Acceptable either way: "Research what people on X think about SQLite". It reads as
both a request for posts and for a summary; either skill gives a useful answer.

With only `grok-research` installed, the post and thread prompts should not load
it (its description excludes them); `--expand-x` still covers the text of
posts it cites.
