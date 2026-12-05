# PR Review Comments

With comments enabled, the skill posts one comment per PR as a durable record
of what it decided and what it checked. The run folder lives on one machine
and is pruned (`monitor.keep_runs`); the comment stays with the PR. Comments
are off by default (`github.post_comments: "never"`).

## When a comment is posted

| Outcome | Posted by | `holds-only` | `migrated-and-holds` | `all` |
| --- | --- | --- | --- | --- |
| Held | `cli.ts comment` after `emit --phase held --record-hold` | yes | yes | yes |
| Ready for human merge (`pr-only`, or branch protection) | `safe-merge` | no | yes | yes |
| Migrated and merged | `safe-merge`, after the merge | no | yes | yes |
| Merged cleanly (no edits) | `safe-merge`, after the merge | no | no | yes |

- Only `pr-only` and `autonomous` runs post. `plan-only` and `dry-run` never do.
- One comment per commit and outcome. A hidden marker identifies it, so a
  retry or a later run that reaches the same verdict on the same commit posts
  nothing. A new commit or a different outcome gets a new comment. If the
  lookup for an earlier comment fails, nothing is posted.
- A comment problem never blocks a merge. `safe-merge` reports it as
  `commentNote`.
- Preview a comment with `cli.ts comment --run-dir <runDir> --repo <repo> --pr <num> --print`.
  It works in any mode and posts nothing.

## What it contains

Every comment is built from recorded run state, never written free-form:

- the outcome, reviewed commit, run ID and mode, track, the skill's diff
  stats, and CI state;
- the Blind Verifier's verdict, harness/model and isolation, plus the first
  line of each blocking or warning finding (up to five);
- the one-line summary (`--refactor-summary`);
- for holds: the hold marker that later runs honour, the hold reason, and the
  Decision Brief's risk, recommendation and options;
- proof file **names** (the files stay in the local run);
- screenshots, only when `github.attach_screenshots` is on.

## What it never contains

| Never posted | How |
| --- | --- |
| Logs, proof text, prompts, transcripts | Text proof is listed by name only; nothing is read from logs |
| Local paths, user and host names | Worktree, run-dir, home, temp and Windows user paths become placeholders; the OS user and host names become `<local>` |
| Secrets | Token, key and `password=`-style strings become `<redacted>` |
| `@mentions` | Every `@name` and `@org/team` is put in a code span, where GitHub never pings |
| Issue references, links, HTML, entities | `#12`, `owner/repo#12`, URLs go in code spans; markdown links become their text; `<`, `>` and `&` are escaped, so planted HTML or `&#64;` entities cannot render. Bare commit SHAs may still autolink to commits, which pings no one |
| Planted hold or review markers | `<!--` and the marker prefix are broken in all variable text, code spans included, and a hold marker counts only on a line of its own |
| Screenshots of real sessions or data | Off by default; enable per repo only where screenshots show no real data |
| Security-sensitive text on public repos | The summary, findings and hold-brief fields that read as security issues (CVE/GHSA IDs, XSS, SQL injection, auth, bypass, credentials, secrets…) are withheld, with a pointer to the local run |

Variable text is cut to length before it is escaped, so a cut cannot open a
code span. Bidi overrides and zero-width characters are removed. Before
posting, `assertCommentSafe` re-checks the finished body and refuses to post
if any mention, entity, link, HTML, issue reference, local path or
secret-looking string is left outside a code span.

Release notes and changelogs are untrusted (`supply-chain.md`). They never
reach the comment directly. They can only shape what the Worker writes in its
summary or the Verifier writes in a finding, and both go through the same
scrubbing.

## Settings

```json
{
  "github": { "post_comments": "never", "attach_screenshots": false },
  "repos": {
    "owner/game": { "github": { "post_comments": "all", "attach_screenshots": true } },
    "owner/app": { "github": { "post_comments": "migrated-and-holds" } }
  }
}
```

- `attach_screenshots` attaches image proof (`.png`, `.jpg`, `.gif`, `.webp`,
  up to six, 10 MB each) whose real path is in the PR's own `proof/` folder;
  symlinks are refused. GitHub hosts the uploads at public URLs on public repos.
- A repo's own config file can post fewer comments than your global config
  (`post_comments` only narrows) and can turn `attach_screenshots` off, never on.
- Generic account and host names (`root`, `node`, `runner`, `localhost`…) are
  not redacted as words; they identify no one.
- `attach_proof` was renamed to `attach_screenshots`. The old key is rejected,
  because text proof is no longer attached.
