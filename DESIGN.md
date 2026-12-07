# Dude, Where's My Pipeline? — Design

A Chromium (Edge/Chrome) Manifest V3 browser extension that adds a live
**Pipelines** card to the top of the Azure DevOps PR Overview tab. The card is
styled like ADO, with green checks, blue spinners, and links, using the page's
own theme variables. With **zero manual configuration**, it lists in one
ordered list every pipeline the PR will cause to run:

- build-validation pipelines, runs on `refs/pull/{id}/merge`, and anything
  those runs trigger, followed by
- pipelines whose CI trigger (`trigger:`) matches the PR's target branch (grey
  "Runs on merge to main" note), plus everything they trigger in turn.

Internally these are two *phases* (`pr`, `merge`) so the same pipeline can
appear once for the PR run and once for the post-merge run. The UI shows them
as a single list.

For every pipeline the card shows:

- an ADO-style status icon and current status, or **Not yet run**
- stages inside the run, each with its own status icon
- why it is expected ("Runs on merge to main", "Triggered by Official
  (pipeline completion trigger)"), or why it **won't** run
- **Up next**, **Waiting on X**, or **Blocked** hints, plus duration
- a link to the run, and to the pipeline definition

## UI placement

- **Overview tab:** the card is inserted directly above the Overview's
  Description card. It is located by its header text, falling back to the
  first `.bolt-card` in the PR details page. A `MutationObserver` re-inserts it
  if ADO re-renders the column.
- **Other tabs** (Files, Commits, …): hidden.
- **Fallback:** if the Overview layout isn't recognized within about 4 s, a
  floating card is shown instead. An option forces floating mode on every tab.
- **Styling:** colors come from ADO CSS variables (`--text-primary-color`,
  `--callout-background-color`, `--communication-foreground`, …), which inherit
  into the shadow root, so light and dark themes match the page. Fonts are
  inherited from the page.

## Speed

- **Instant paint:** the last result for each of the 30 most recent PRs is kept
  in `chrome.storage.local`. Any tab, including a reload, paints it
  immediately, then refreshes.
- **Early start:** the content script runs at `document_start`, so requests go
  out while ADO's own page is still loading. The card is inserted once the
  Overview renders.
- **Request hints:** the project ID, repo ID, pipeline IDs and time window from
  the previous refresh are stored with the result. On the next load, the PR,
  policy evaluations, the runs query and the cached graph are all requested
  **at once**. Measured on One: ~160–250 ms to full statuses, versus ~560 ms
  without hints.
- **Progressive stages:** each run's stage timeline repaints as soon as it
  arrives.
- **Progressive render:** predictions (from the cached YAML graph) are shown
  before run lookups and stage timelines finish.
- **Parallel requests:** the PR, merge-ref runs, policy evaluations (project id
  remembered after the first refresh), and the cached graph load all run in
  parallel. Downstream run lookup and timeline fetches also run in parallel.
- **Fewer requests:** pipeline names come from runs and the cached repo graph,
  so ADO is asked only for leftovers. A single scoped run query covers both
  phases. Completed timelines are cached.
- **No project-wide queries:** everything is scoped to the PR repo or to
  specific pipeline ids.

Per refresh:

| Call | Time |
| --- | --- |
| project-wide `builds?branchName=refs/pull/N/merge` (removed) | 45–50 s |
| `builds?definitions={repo + policy + predicted}&minTime={PR created}` | ~0.1–1.6 s |
| PR / policy evaluations / definitions / YAML | ~0.1–0.3 s |
| **Whole refresh (graph cached)** | **~0.3 s** typical; ADO occasionally spikes a single call to 2–10 s |

Flow: PR → (policy evaluations ‖ cached graph) → first paint, with validation
statuses taken directly from the policy evaluations → **one** scoped runs query →
statuses → stage timelines (stage records only, cached once a run completes).

## Where the order comes from: the PR repo's pipeline YAML

1. `GET _apis/build/definitions?repositoryId={prRepo}&repositoryType=TfsGit&includeAllProperties=true`
   lists the pipelines whose YAML lives in the PR's repo, with YAML path,
   default branch, queue status, and trigger settings. Scoping to one repo keeps
   this fast in very large projects. Paging is best-effort
   because ADO rejects continuation tokens on this query with HTTP 400 in large
   projects.
2. Each YAML file is fetched from the repo's default branch and parsed with the
   vendored `js-yaml` (safe JSON schema). Two things are extracted:
   - **CI trigger** (`trigger:`): list, string, `none`, the object form with
     `branches` / `paths` / `batch`, or absent (ADO default: all branches).
   - **Pipeline completion triggers** (`resources.pipelines[*].trigger`): the
     upstream `source`, plus optional `branches`, `stages`, and `tags` filters.
3. Definition trigger settings are honored. A **UI override** of the YAML CI
   trigger uses the definition's branch/path filters, and a definition with **no
   CI trigger** (CI disabled in the UI) is excluded. Classic definitions'
   CI and build-completion triggers are included.
4. `source` names are resolved (case-insensitive, folder paths supported)
   against the repo's pipelines **plus** the PR's own pipelines, which may live
   in other repos.

**Caching.** Results are cached in `chrome.storage.local` per repo. Definitions
refresh hourly; YAML is re-read **only when the repo's default-branch head
commit moves**. The scan runs in the background, and the panel shows progress.
Disabled pipelines are skipped, since they never run.

**Rate limits.** ADO throttles per user, across all of that user's ADO traffic,
so the extension must never push someone into throttling. Every request goes
through one gate in `adoClient`:
- On a **429** (or a 503 with `Retry-After`), all requests pause for
  `Retry-After` (default 30 s) and are retried up to 3 times.
- `Retry-After` on a successful response, or `X-RateLimit-Remaining` under 10 %
  of `X-RateLimit-Limit`, pauses requests until the reset (at most 60 s).
- The card's footer shows "rate-limiting… resuming in Ns" while paused.

Large repos (measured: 936 YAML files, which hit 429s at about 560 reads):
- After **500 file reads** in one scan, the scan drops to 2 concurrent reads
  with a 500 ms gap.
- The footer asks the user to keep the tab open, and warns that after-merge
  pipelines may be missing until the scan finishes.
- Progress is saved every 50 reads.
- An unfinished scan (tab closed, reads failed) resumes on the next visit and
  reads only what's missing. Failed reads are never cached.
- Because `main` moves constantly in large repos, a full scan is reused for
  **1 hour** even after the head moves. Newly added pipelines are still read.

## Predicting what runs

**PR phase.** Starting from the PR's pipelines, completion-trigger edges are
walked breadth-first, with each branch filter evaluated against the upstream
run's branch (`refs/pull/{id}/merge`). A `branches: [main]` filter therefore
does **not** fire for PR runs. Those pipelines are listed as "Will not run for
this PR" with the reason.

**After-merge phase.** Pipelines whose CI branch filter matches the PR's target
branch become roots, provided their **path filter** matches at least one file
changed by the PR. Path filters are case-sensitive repo-root prefixes with `*`
wildcards. Pipelines that fail the path filter, or are paused or disabled, are
listed as "Will not run after merge". From the roots, completion triggers are
walked with the target branch, so `branches: [main]` downstream pipelines
**are** predicted here.

Shared rules:

- Excludes win; no includes means all branches.
- A same-repo downstream pipeline runs on its upstream's branch; a cross-repo
  one runs on its default branch.
- Paused or disabled definitions won't run.
- The same pipeline can appear in both phases, keyed by phase and definition.

## Following the real runs (scoped, fast)

All run queries are restricted to specific pipeline ids, never project-wide.

- **PR phase:** `builds?definitions={predicted ids}&minTime={first PR run}`.
  Matching starts from the PR's runs via `triggeredByBuild`, transitively.
- **After merge** (PR `completed`): `builds?definitions={CI roots + downstream}&minTime={closedDate - 10m}`.
  The CI run is the one on the target branch whose `sourceVersion` is the PR's
  merge commit; otherwise, for batched CI, the first run queued after the
  merge. Downstream runs are then followed from it.
- A downstream pipeline is matched only to the run triggered by the
  **current** upstream run. An older one is shown as "previous run".

## Status model

| Display state | Derived from |
| --- | --- |
| Not yet run | No run yet (or only one from an earlier upstream run) |
| Runs when the PR is merged | After-merge phase while the PR is active |
| Queued / Running | build `notStarted` / `inProgress` |
| Succeeded / Partially succeeded / Failed / Canceled | build `completed` + `result` |
| Expired (re-queue needed) | policy `context.isExpired` on a finished run |
| Will not run | policy path filter, trigger branch/path filter, paused/disabled pipeline, or abandoned PR |

Ordering is phase first, then a topological sort over trigger edges. Ties are
broken by queue time, then chain depth, then required before optional, then
name. Triggers are OR-ed: any upstream firing (or the named stages of a
stage-filtered trigger succeeding) makes a pipeline **up next**. After-merge
pipelines don't drive fast polling until the PR completes.

## Other repos: what runs after merge elsewhere

Many post-merge chains leave the repo, often without any pipeline trigger
naming the upstream pipeline. Measured example (Repo A):
GSA-HelmChart-Official runs a release script that **commits** a request file
to `Repo B`. Pipelines in
PipelineA have a **repository-resource trigger** on that
repo, so the commit starts them.

For each pipeline in the **After merge** set, the extension finds:

| Link | How it is found |
| --- | --- |
| **repo-commit** | The pipeline (or any same-repo template it includes) checks out repo R with `persistCredentials: true`, so it can push to R. Code Search for `"R" ext:yml`, then keep files whose `resources.repositories` has a `trigger:` on R. |
| **completion** | Code Search for `"<pipeline name>" ext:yml`, then keep files whose `resources.pipelines` triggers on it. |
| **consumer** | Same search; keep `resources.pipelines` entries with `trigger: none`. These pipelines use the artifacts but are not started automatically. |

Matching files are mapped to pipelines with one definitions call per repo,
comparing YAML paths. Disabled or paused pipelines are hidden, with a count in
the footer. Consumers are collapsed into one **"N pipelines use these
artifacts"** row.

**Matching the real runs.** A repo-commit link has no `triggeredByBuild`.
The downstream run is the one queued after the upstream's merge run whose
build number or CI commit message contains the upstream build number. If the upstream
finished more than 30 minutes ago and no run matches, that watcher shows **"Not
started by … (it watches <branches>)"**, because its branch filter didn't match
what was committed.

**Cost and auth.** Code Search is org-wide and slow (~4–9 s in msazure), so
it runs in the background and is cached per upstream pipeline for a day.
Normal refreshes stay ~0.4 s. Code Search is only served by
`almsearch.dev.azure.com`, whose CORS policy (`Allow-Origin: *`) rejects
requests carrying the page's cookies. ADO's own web UI handles this by asking
its origin for a short-lived **session token**: `POST {org}/_apis/WebPlatformAuth/SessionToken`
with the platform's empty AppId, authenticated by the normal sign-in. It then
sends that token as `Authorization: Bearer` to almsearch, which CORS allows.
The extension does exactly the same. The token is cached until shortly before
it expires and refreshed once on a 401. No extra permissions or stored
credentials are needed. If Code Search still fails, the footer says so and
everything in-repo keeps working.

## Architecture

```
manifest.json
vendor/js-yaml.min.js   MIT, copied from node_modules via `npm run vendor`
src/
  lib/prContext.js      URL -> { org, orgBase, project, repo, prId }     (pure)
  lib/triggerGraph.js   YAML/definition triggers -> edges, CI roots      (pure)
  lib/statusModel.js    runs + predictions -> ordered, phased view model (pure)
  lib/adoClient.js      ADO REST (same-origin, cookie auth)
  lib/graphService.js   per-repo trigger scan (+ same-repo templates) + cache
  lib/crossRepo.js      other-repo discovery via Code Search, cached 24 h
  lib/collector.js      per-refresh orchestration
  ui/panel.js           Overview card (shadow DOM, ADO theme vars) + floating fallback
  content.js            SPA navigation, polling, wiring
options/                refresh, placement, discovery, Code Search token
test/                   node:test suites, including end-to-end fake-ADO tests
```

Classic (non-module) content scripts share `globalThis.DWMP`; there is no build
step.

## Authentication & security

- Same-origin `fetch` with `credentials: 'include'` reuses the signed-in ADO
  session, so the extension sees only what the user can see.
- `X-TFS-FedAuthRedirect: Suppress` makes ADO return 401 instead of an HTML
  sign-in redirect.
- The manifest requests only `storage`; content scripts run only on
  `dev.azure.com` and `*.visualstudio.com`. Code Search uses an ADO session
  token obtained from the page's own origin, the same way ADO's web UI does.
- No tokens are stored; every request uses the browser's Azure DevOps sign-in.
- The UI uses `textContent` only, and links are restricted to `https:`.

### Why not the ADO MCP server?

MCP servers run beside an AI agent, not inside a browser page, so an extension
cannot call one. The ADO MCP server also wraps these same REST APIs, so it
would not be faster. The speed fix is query scoping: per-repo definitions,
per-definition run lookups, and cached YAML.

## Limitations / future work

- Other repos are searched only for pipelines that run **after merge**, one
  hop deep. A downstream pipeline's own downstream is not expanded. Pipelines
  started by scripts calling the REST API directly (e.g. `_apis/pipelines/{id}/runs`)
  aren't predicted. They appear only if a repo, pipeline, or commit link exists.
- Triggers are read from the default branch. If the PR itself changes a
  trigger, the prediction reflects the old trigger until merge.
- Pipeline resources declared via `extends` templates are not detected (v2:
  `POST _apis/pipelines/{id}/preview` for expanded YAML).
- Tag-filtered completion triggers are annotated "requires tag"; tags can't be
  predicted.
- Scheduled triggers aren't shown.
- Large repos still cost one read per YAML file on the first scan. Planned:
  - Incremental refresh via `diffs/commits` between the old and new head, so
    only changed files are re-read.
  - Bulk first scans (folder zip download, or `itemsbatch` object IDs).
  - Optionally, a shared per-repo graph built by a scheduled pipeline.
- Firefox would need `content.fetch` or a background-proxied request.

## Testing

`npm test` (Node ≥ 18) covers URL parsing; CI, completion and path-filter
parsing and matching; graph expansion and CI roots; the phased status model;
and an end-to-end fake-ADO scenario modelled on a OneBranch repo: PR pipeline,
`trigger: [main]` Official, UI-disabled Buddy, and a `branches: [main]` release
chained to Official. It also covers HTTP 400 on paging, no project-wide queries,
and YAML cache reuse.
