# tree.json format

One file per topic at `~/learning/<slug>/tree.json` (or `$LEARN_HOME/<slug>/tree.json`).
`tree.py render` validates it and names every problem at once.

## Top level

| Field | Required | Meaning |
|---|---|---|
| `topic` | yes | Display name: `"Postgres internals"` |
| `slug` | no | Folder name, lowercase words joined by `-` |
| `goal` | no | Why the user is learning it, in their terms. Steers depth |
| `source` | no | `{"kind": "general"}` or `{"kind": "codebase", "path": "~/code/myapp", "commit": "<sha>"}` |
| `created`, `updated` | no | ISO dates. The script sets `updated` on every write |
| `nodes` | yes | Non-empty list of nodes (below) |
| `sessions` | no | `[{"date": "2026-12-01", "summary": "..."}]`, appended by `tree.py session` |

## Node

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | Short, stable kebab-case id. Never rename one in use |
| `title` | yes | Two to four words, shown on the map |
| `summary` | no | One sentence: what it is |
| `why` | no | One sentence: why it matters for the user's goal |
| `branch` | no | Group name. Nodes in a branch share a colour on the map |
| `requires` | no | Ids of direct prerequisites. Must exist and must not form a cycle |
| `state` | no | `new` (default), `learning`, `understood`, `verified` |
| `refs` | no | Files (`path:line`), docs or URLs the node is grounded in |
| `notes` | no | What was covered, appended by `set --note` |
| `misconceptions` | no | Misunderstandings seen, appended by `set --misconception` |
| `updated` | no | ISO date, set by `set` |

Shown but not stored: a `new` node is **available** when every prerequisite is
`understood` or `verified`, and **locked** otherwise. A node marked known at placement
is `understood` even if its prerequisites aren't.

## Example

```json
{
  "topic": "Postgres internals",
  "slug": "postgres-internals",
  "goal": "Debug slow queries and table bloat at work",
  "source": {"kind": "general"},
  "created": "2026-12-01",
  "nodes": [
    {"id": "tables-rows", "title": "Tables and rows", "branch": "Storage",
     "summary": "A table is a heap of row versions (tuples) stored in 8 KB pages.",
     "why": "Everything else is about how these pages are read and kept clean.",
     "state": "understood", "notes": ["known at start"]},
    {"id": "heap-pages", "title": "Pages and the heap", "branch": "Storage",
     "requires": ["tables-rows"], "summary": "How tuples are laid out inside a page."},
    {"id": "mvcc", "title": "MVCC", "branch": "Concurrency", "requires": ["tables-rows"],
     "summary": "Each update writes a new row version; readers see the version their snapshot allows.",
     "why": "It is where bloat comes from."},
    {"id": "btree", "title": "B-tree indexes", "branch": "Storage", "requires": ["heap-pages"]},
    {"id": "vacuum", "title": "Vacuum", "branch": "Concurrency", "requires": ["mvcc", "heap-pages"]},
    {"id": "planner", "title": "Query planner", "branch": "Queries", "requires": ["btree"]},
    {"id": "bloat", "title": "Bloat and tuning", "branch": "Concurrency", "requires": ["vacuum", "planner"]}
  ]
}
```

For a codebase, ground titles and refs in the real code:

```json
{"id": "session-store", "title": "Session store", "branch": "Auth",
 "requires": ["request-pipeline"],
 "summary": "Sessions are rows in Redis keyed by a signed cookie id.",
 "refs": ["src/auth/session.ts:40", "src/auth/cookie.ts"]}
```
