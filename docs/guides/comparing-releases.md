# Comparing two releases

A tool's `definitionHash` covers its name, description, schemas and annotations. It does not cover what the tool does, so a change in a handler, a service or the shared runtime reaches users with no hash moving. `compare-releases.mjs` lists both kinds of change for the person who reviews a release.

```bash
pnpm run compare:releases v1.22.1 v1.23.0 --out /tmp/comparison
```

It writes `release-comparison.json`, the full report, and `release-comparison.md`, a summary in reading order.

| Option                   | Use                                                                                                                                                                                                                                                      |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--out <dir>`            | Where to write. Required.                                                                                                                                                                                                                                |
| `--admitted <file>`      | Any text file holding the definition hashes an application admits. The report then says which old and new hashes are in it.                                                                                                                              |
| `--from-dir`, `--to-dir` | An existing checkout of that ref, installed and built, with no uncommitted changes. An out-of-date build is noticed for tool definitions, not for prompts or resources. Without it the script checks the ref out in a temporary directory and builds it. |

Building runs the code of both refs, so compare only refs you trust. Allow about 4 GB of free memory. No credentials are used: the servers are booted in an empty directory with an empty environment, and the build gets only what pnpm needs (your registry settings among them). If a run is killed outright, `git worktree prune` removes what it left registered.

**Keep a report private until the release is public.** It names the exact code that changed, including a fix that has not been announced.

## What it reports

Each tool gets one `change`, the most specific that applies:

| `change`                 | Meaning                                                                                                                           |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `added`, `removed`       | The tool is advertised in one release only.                                                                                       |
| `definition_changed`     | The advertised definition differs. `definitionDiff` lists each field.                                                             |
| `code_changed`           | Same definition, but its handler or something the handler calls changed. `code` says what, and through which calls it is reached. |
| `shared_runtime_changed` | Only code that runs for every tool of the server changed.                                                                         |
| `dependencies_changed`   | Only third-party code the server installs at run time changed.                                                                    |
| `no_change_detected`     | The script found nothing. That is a statement about the script, not about the tool.                                               |

`evidence.finding` compares the tool's entry in `verification.json` with both releases, and `releasesWithThatDefinition` names the tags that shipped the definition the live run used. `throughGateway` does the same for `routed-verification.json`. `admission.effect` says what an application that admits tools by hash would do. `same_hash_hides_a_code_change` is the one to look for: the admission stays in force, and nothing else will point out that the code changed.

`signals` (`authentication`, `account_scope`, `financial_execution`, `verification_sensitive`) are keyword matches on the changed code. They order the reading. A change with no signal still has to be read.

## What it does not do

It has no result that means a change is acceptable, and it exits 0 whenever a report was written. It never edits a verification ledger, admits a tool or replaces the owner's review.

`cannotDetermine` lists what the script knows it could not work out: changed code whose users it did not find, exports that now lead elsewhere, load order, build inputs and deployment files it could not tie to a tool, files it cannot read, tools whose code it did not find, and disagreements between a built server and its committed hash. While such a change exists, `personMustReview` says so on every tool it could reach: those of one server for a file of that server, otherwise all. That list is never empty. The report's `limits` list the rest. The main ones:

- A call through an untyped value or a computed name is linked by name where possible and counted, not followed exactly.
- A change on the ad platform's side is in neither release.
- Dependencies are compared by locked version and integrity, not read.
- Servers are booted with default settings.
- Some ways of writing code are not followed, because the source uses none of them today: a namespace import handed on whole (`{ ns }`, `{ a, ...rest } = ns`, `import(x).then((m) => Object.values(m))`), `export *` moved from one outside module to another, a new `export *` of a file that runs code when loaded, and two JSON imports swapped with each other. Check the changed files for these by hand.
- Live evidence is matched by definition hash. If it was recorded before an older code change with the same hash, only a comparison across that change shows it.

## How the code is traced

`scripts/lib/release-compare/source-graph.mjs` splits the TypeScript source into declarations and records which refers to which, with the type checker. A declaration counts as changed when its code differs, or when a name in it now leads to another function (`retargeted`). Comments and formatting are ignored. Where a target is uncertain (an interface, an overridden method, an untyped value) it links the members of that name in the same package and the shared libraries, so the report can name a tool that a change does not affect. Every changed declaration appears in the report, whether or not a tool was found for it.
