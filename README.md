# Dude, Where's My Pipeline?

An Edge/Chrome extension that adds a live **Pipelines** card to the top of the
Azure DevOps PR Overview tab, styled like ADO's own pipeline lists. It shows
every pipeline the PR will cause to run, in run order:

- the PR's validation pipelines and what they trigger
- the pipelines that run when the PR merges, tagged **Runs after merge**
  (`trigger:` on the target branch), and everything chained after them
- pipelines in **other repos** that run after merge, for example ones that
  watch a repo your release pipeline commits to, shown with "in <repo>".
  Pipelines that only **use the artifacts** are grouped in one collapsible row.

Each row has a status icon (green check, running spinner, …), current status or
**Not yet run**, stage progress, *up next* / *waiting* / *blocked* hints, and
links to the run and pipeline.

No configuration is needed. The extension reads the PR repo's pipeline YAML and
follows the actual runs as they start. See [DESIGN.md](DESIGN.md).

![Example](doc\example.png)



## Install (developer mode)

1. Open `edge://extensions` (or `chrome://extensions`).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select this folder.
4. Open any PR in `https://dev.azure.com/...` or `https://*.visualstudio.com/...`.
   The card appears at the top of the Overview tab, falling back to a floating
   card if the Overview layout isn't recognized.

The first visit to a repo's PR reads that repo's pipeline YAML in the
background; the card's footer shows progress. Later visits use the cache and
re-read YAML only when the repo's default branch has changed (in large repos,
at most once an hour).

In very large repos (500+ YAML files), the scan slows down to avoid Azure DevOps
rate limits. Keep the tab open to let it finish; progress is saved, and it
resumes on your next visit. If Azure DevOps rate-limits you anyway, the
extension pauses all of its requests and the footer shows when it will resume.

No PAT is needed. The extension uses your existing Azure DevOps sign-in.

## Options

| Setting | Default |
| --- | --- |
| Refresh while active | 20 s |
| Refresh when all finished | 60 s |
| Where to show the list | Top of the Overview tab |
| Discover downstream pipelines automatically | on |
| Also find pipelines in other repos that run after merge | on (Code Search, cached for a day) |
| Show stages | on |

## Development

```powershell
npm install      # dev dependency: js-yaml
npm run vendor   # copy js-yaml into vendor/ after upgrading it
npm test
```

Edit the files, then click **Reload** on the extension card. There is no build step.
