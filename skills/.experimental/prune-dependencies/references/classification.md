# Classification

How to decide what each direct dependency should become. Classify from
evidence in `inventory.md`, not from the package's reputation.

## Verdicts

| Verdict | Use when | Required evidence |
|---|---|---|
| `remove` | Nothing references it, directly or implicitly | Empty usage search **and** every item on the implicit-usage checklist (`ecosystems.md`) checked. A tool such as Knip or deptry agreeing raises confidence. |
| `replace-native` | The language, runtime or standard library now does it | The API exists on the project's *supported runtime floor* (from `engines`, `.nvmrc`, `.ruby-version`, `requires-python`, the `go` directive, Dockerfiles, CI matrices), and its behavior covers the used surface. |
| `swap` | A lighter or better-maintained library does the same job, or the same package from a safer source | Smaller transitive tree or healthier upstream, compatible enough API for the used surface, permissive license, not itself brand new. Also covers moving a git/URL-sourced dependency to the registry release of the same package when one exists (check the pinned revision has nothing unreleased). |
| `inline` | A micro-utility, or a narrow slice of a larger library | Small used surface, few call sites, reimplementation of roughly 50 lines or less, permissive license, behavior testable. **Caution on interactive TTY/terminal-control libraries** (spinners, prompts, raw-mode/stdin suppression, resize-aware wrapped-row clearing such as `ora`): faithfully matching PTY behavior rarely fits under ~50 lines—prefer `keep` or `swap` unless the used surface is strictly non-interactive or trivially static. |
| `vendor` | Upstream is abandoned or needs a local patch, and nothing maintained replaces it | Too big to inline, small enough to own, permissive license, and someone accepts owning its security fixes (the ledger re-check covers this). |
| `trim` | The package stays, but the app loads components of it that it does not use | Meta-packages and frameworks with optional parts: Rails frameworks required in `config/application.rb`, Django `INSTALLED_APPS`, Spring starters, framework modules. Evidence that the component is unused (no models/tables/routes/config using it) and what loading it costs (routes or endpoints exposed, advisories in it, system libraries or gems kept only for it). |
| `regroup` | It is used, but declared in a wider scope than it needs | A deploy or dev tool in the production group (installed into production images), dev tools published as a package extra instead of a dev-only group, a build tool in runtime `dependencies` of a *published* package. Evidence of where it is actually used. |
| `keep` | It earns its place | Broad use, healthy upstream, no clearly lighter alternative, or replacement effort far above payoff. |
| `keep-core` | It is in a never-home-roll domain and none of `remove`, `replace-native` or `swap` applies | Domain match (below). |

Prefer, in order: `remove` > `trim` > `replace-native` > `swap` > `regroup` >
`inline` > `vendor`. Vendoring is the last resort because it keeps all the
code and drops the patch stream.

## Never home-roll

For a package whose main job falls in one of these domains, the only allowed
verdicts are:

- `remove`, if nothing uses it;
- `replace-native`, if the runtime or standard library provides it (for
  example `node-fetch` → `fetch`, `pytz` → `zoneinfo`, `toml` → `tomllib`):
  the platform's maintainers then own the subtle bugs;
- `swap`, to another maintained library (or the same package from the registry);
- `trim` or `regroup`, which change what is loaded or where, not the code;
- `keep-core` otherwise.

Never `inline`, `vendor` or rewrite it by hand, unless the user explicitly
overrides for that specific package. This rule is stated the same way in
`SKILL.md` and checked by the verifier.

- Cryptography, hashing for security, random tokens, key handling, JWT/JOSE
- TLS, HTTP client/server internals, WebSocket protocol handling
- Authentication, sessions, OAuth/OIDC, password hashing, permission checks
- HTML/XML/SQL sanitization and escaping, CSRF/XSS protection
- Time zones, calendars, date arithmetic across DST (simple formatting of a
  UTC timestamp is fine to inline)
- Parsers and serializers for complex or adversarial formats: HTML, XML, YAML,
  Markdown, CSV with quoting, email/MIME, URLs, character-set detection,
  Unicode normalization, regex engines
- Database drivers, ORMs, migration tools, connection pools
- Framework and runtime cores, build tool cores, test frameworks
- Native bindings and anything with a compiled extension
- Payments, money and currency arithmetic, tax rules
- Compression, image/video/audio codecs

When a package only *partly* touches one of these (for example a utility
library whose used surface is `debounce`, but which also ships an escape
function the repo does not use), judge by the used surface.

## Rubric

Give each candidate four ordinal ratings, each with one line of evidence.
No numeric scores.

**Payoff**: what removing it buys. Judge the tree that matters: for a package
published to a registry (a CLI or library), the **published runtime closure**
users install, not the repo's dev tree, where shared packages make a runtime
dependency look free ("exclusive 0"); for an application, the production
install (image or bundle).
- high: runtime dependency with install scripts or native code, large
  transitive tree (roughly 10+), deprecated or unmaintained, open advisories
  (including advisories in a component the app loads but does not use),
  a git/URL source tracking a branch, or a package in a recently compromised
  family
- medium: runtime dependency with a modest tree, or a dev dependency with a
  large tree
- low: small dev-only dependency, or already a single tiny package with no
  dependencies

**Effort**: how much work the change is.
- low: unused, or a mechanical one-to-one replacement at a few call sites
- medium: tens of call sites, or a small reimplementation with tests
- high: wide API surface, behavioral differences to bridge, or many packages
  in a monorepo

**Risk**: how likely the change is to break behavior unnoticed.
- low: call sites well covered by existing tests, behavior easy to pin down,
  not user-visible
- medium: partial test coverage, user-visible output, or subtle defaults
  (encoding, ordering, error types, async timing)
- high: poor coverage on the call sites, near a never-home-roll domain, or
  runtime-floor uncertainty

**Confidence**: how complete the evidence is.
- high: usage search, implicit-usage checklist and (if available) a tool all
  agree
- medium: one source of evidence, or dynamic usage that search cannot rule out
- low: unfamiliar stack, metaprogramming, string-built imports, or research
  was limited

Sort the shortlist by payoff (high first), then by effort + risk (low first).
A candidate with low confidence goes on the shortlist only if payoff is high,
and the report says what would raise confidence.

## Licenses

- Permissive (MIT, BSD, ISC, Apache-2.0, 0BSD, Unlicense, Zlib, Python-2.0):
  `inline` or `vendor` allowed. Keep the copyright and license notice in the
  provenance header (Apache-2.0: also any `NOTICE` text).
- Weak or strong copyleft (LGPL, GPL, AGPL, MPL, EPL, CDDL) or unknown /
  custom licenses: never `inline` or `vendor`, and never "rewrite from
  scratch" as a way around the license. Use `keep` or `swap`.
- `swap` targets must have a license compatible with the project's.

## Ledger interaction

- A prior ledger decision stands unless its `revisit` date has passed or its
  trigger is met; list it under "Previously decided" with one line.
- A `not-pursued` entry from a verifier rejection is re-proposed only if the
  reason no longer applies (for example a test harness now exists).
