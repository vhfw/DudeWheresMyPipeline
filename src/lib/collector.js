(function (root) {
  'use strict';

  const MAX_TIMELINES = 30;
  const MAX_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;
  const NOT_STARTED_GRACE_MS = 30 * 60 * 1000;

  function shortBranch(ref) {
    return String(ref || '').replace(/^refs\/heads\//, '');
  }

  function policyDefId(p) {
    const id = Number(p && p.configuration && p.configuration.settings && p.configuration.settings.buildDefinitionId);
    return Number.isFinite(id) ? id : null;
  }

  /**
   * Gathers everything needed for one PR and returns the statusModel view model. Two phases:
   *   pr    - build-validation pipelines and runs on refs/pull/{id}/merge, plus what they trigger
   *   merge - pipelines whose CI trigger matches the target branch (run when the PR merges), plus
   *           what they trigger
   *
   * Latency (measured in msazure/One): project-wide build queries by branch take ~45 s, while a build query
   * scoped by definition ids takes ~1.5 s and PR/policy/definition calls ~200 ms. So:
   *   1. PR -> (policies | cached YAML graph | repo pipeline ids) in parallel
   *   2. onPartial: statuses of validation runs straight from policy evaluations, plus predictions
   *   3. ONE runs query scoped to the repo's pipelines + policy pipelines + predicted downstream, since the
   *      PR was created; it yields PR-branch runs, downstream runs and post-merge runs
   *   4. onPartial again with real run data, then stage timelines (cached once a run completes)
   * The collector is meant to be long-lived so caches survive navigation between PRs.
   */
  function createCollector(client, statusModel, triggerGraph, crossRepo) {
    const crossRepoLib = crossRepo || (root.DWMP && root.DWMP.crossRepo);
    const timelineCache = new Map();
    const changedFilesCache = new Map();
    const projectIds = new Map();

    /** Adds candidates whose upstream run is (transitively) one of seed's runs. */
    function follow(seed, candidates, phase) {
      const known = new Set(seed.map((b) => b.id));
      const out = [];
      let added = true;
      while (added) {
        added = false;
        for (const t of candidates) {
          const up = triggerGraph.upstreamBuildId(t);
          if (!known.has(t.id) && up != null && known.has(up)) {
            known.add(t.id);
            out.push({ ...t, _phase: phase });
            added = true;
          }
        }
      }
      return out;
    }

    async function fetchTimelines(ctx, entries, timelines, onEach) {
      const targets = entries
        .filter((e) => e.build && !(e.build.id in timelines))
        .map((e) => ({ id: e.build.id, done: e.state !== 'running' && e.state !== 'queued' }))
        .slice(0, MAX_TIMELINES);
      await Promise.all(
        targets.map(async (t) => {
          if (timelineCache.has(t.id)) {
            timelines[t.id] = timelineCache.get(t.id);
            return;
          }
          try {
            // Keep only stage records; full OneBranch timelines are large.
            const recs = (await client.getTimeline(ctx, t.id)).filter((r) => r && r.type === 'Stage');
            timelines[t.id] = recs;
            if (t.done) timelineCache.set(t.id, recs);
            if (onEach) onEach();
          } catch (_) {
            // Stages are optional; the run status is still shown.
          }
        })
      );
    }

    /**
     * graphApi (optional): {
     *   prepare(repoId)                                  load the cached graph (awaited)
     *   ensure(repoId)                                   start/refresh the repo's trigger scan (non-blocking)
     *   snapshot(repoId, project, extraDefinitions)      current graph or null
     * }
     * hints (optional): ids remembered from the previous refresh of this PR ({ projectId, repoId, lookupIds,
     *   minTime }). With them, the PR, policies, runs and cached graph are all requested at once instead of
     *   waiting for the PR first. The returned model carries fresh `hints` to persist.
     */
    async function collect(ctx, settings, graphApi, onPartial, hints) {
      const warnings = [];
      const mergeRef = `refs/pull/${ctx.prId}/merge`;
      const h = hints || {};
      const readPolicies = (projectId) =>
        client.getBuildPolicyEvaluations(ctx, projectId).catch((e) => {
          warnings.push(`Could not read branch policies: ${e.message}`);
          return [];
        });

      // 1. Everything that can start without the PR, starts now.
      const hintedProjectId = h.projectId || projectIds.get(ctx.projectBase);
      const hintedPoliciesP = hintedProjectId ? readPolicies(hintedProjectId) : null;
      const wantGraph = !!(settings.discoverDownstream && graphApi);
      const hintedPrepareP = wantGraph && h.repoId && graphApi.prepare ? graphApi.prepare(h.repoId) : null;
      const hintedRunsP =
        Array.isArray(h.lookupIds) && h.lookupIds.length && h.minTime
          ? client.getBuildsForDefinitions(ctx, h.lookupIds, h.minTime, 1000).catch(() => null)
          : null;

      const pr = await client.getPullRequest(ctx);
      const project = (pr.repository && pr.repository.project) || {};
      const repoId = pr.repository && pr.repository.id;
      const targetRef = pr.targetRefName || null;
      projectIds.set(ctx.projectBase, project.id);
      const policiesP = hintedPoliciesP && hintedProjectId === project.id ? hintedPoliciesP : readPolicies(project.id);

      const discover = !!(wantGraph && repoId);
      if (discover) {
        if (hintedPrepareP && h.repoId === repoId) await hintedPrepareP;
        else if (graphApi.prepare) await graphApi.prepare(repoId);
        graphApi.ensure(repoId);
      }
      const projectRef = { id: project.id, name: project.name };
      const definitions = {};
      let graph = discover ? graphApi.snapshot(repoId, projectRef, definitions) : null;

      // Repo pipeline ids scope the runs query; take them from the cached graph when available.
      const repoDefsP = graph
        ? Promise.resolve(Object.values(graph.definitions).filter((d) => !d.external && d.repoId === repoId))
        : repoId
          ? client.listDefinitionIdsForRepo(ctx, repoId).catch(() => [])
          : Promise.resolve([]);
      const [policies, repoDefs] = await Promise.all([policiesP, repoDefsP]);
      for (const d of repoDefs) definitions[d.id] = { id: d.id, name: d.name, path: d.path };

      const rootIds = new Set();
      for (const p of policies) {
        const id = policyDefId(p);
        if (id != null && !(p.configuration && p.configuration.isEnabled === false)) rootIds.add(id);
      }

      const fillNames = async (ids) => {
        const g = graph ? graph.definitions : {};
        const left = [];
        for (const id of ids) {
          if (id == null || definitions[id]) continue;
          if (g[id] && g[id].name) definitions[id] = { id, name: g[id].name, path: g[id].path };
          else left.push(id);
        }
        if (!left.length) return;
        Object.assign(
          definitions,
          await client.getDefinitions(ctx, left).catch((e) => {
            warnings.push(`Could not read pipeline names: ${e.message}`);
            return {};
          })
        );
      };

      const prInfo = {
        id: ctx.prId,
        title: pr.title,
        status: pr.status,
        targetRefName: targetRef,
        targetBranch: shortBranch(targetRef),
        lastMergeCommitId: pr.lastMergeCommit && pr.lastMergeCommit.commitId,
      };

      let changedFiles = null;
      const predict = async () => {
        if (!graph) return [];
        const prNodes = triggerGraph.expand({
          roots: [...rootIds].map((definitionId) => ({ definitionId, branch: mergeRef, repoId })),
          edges: graph.edges,
          definitions: graph.definitions,
          phase: 'pr',
        });
        let ciNodes = [];
        let mergeNodes = [];
        if (targetRef && pr.status !== 'abandoned') {
          const needsPaths = Object.values(graph.ciTriggers).some(
            (c) => c && c.paths && (c.paths.include.length || c.paths.exclude.length)
          );
          if (needsPaths && changedFiles === null) {
            const cacheKey = `${repoId}|${ctx.prId}|${pr.lastMergeSourceCommit && pr.lastMergeSourceCommit.commitId}`;
            if (!changedFilesCache.has(cacheKey)) {
              changedFilesCache.set(
                cacheKey,
                await client.getPullRequestChangedFiles(ctx, repoId, ctx.prId).catch((e) => {
                  warnings.push(`Could not read changed files: ${e.message}`);
                  return null;
                })
              );
            }
            changedFiles = changedFilesCache.get(cacheKey);
          }
          ciNodes = triggerGraph.ciRoots({
            definitions: graph.definitions,
            ciTriggers: graph.ciTriggers,
            targetBranch: targetRef,
            changedFiles,
          });
          mergeNodes = triggerGraph.expand({
            roots: ciNodes.filter((n) => n.applies).map((n) => ({ definitionId: n.definitionId, branch: targetRef, repoId })),
            edges: graph.edges,
            definitions: graph.definitions,
            phase: 'merge',
          });
        }
        return [...prNodes, ...ciNodes, ...mergeNodes];
      };

      const makeModel = (nodes, builds, timelines) => {
        const model = statusModel.buildModel({
          pr: prInfo,
          mergeRef,
          policies,
          builds,
          definitions,
          graph: { nodes },
          timelines,
          projectBase: ctx.projectBase,
        });
        model.warnings = warnings.slice();
        model.graphProgress = graph ? graph.progress : null;
        model.graphReady = !!graph;
        model.crossRepo = xrepoState
          ? { pending: xrepoState.pending, error: xrepoState.error, hiddenDisabled: xrepoState.hiddenDisabled || 0, found: xrepoState.found || 0 }
          : null;
        return model;
      };

      // 2. Predictions + policy-reported statuses: no run queries needed yet.
      await fillNames(rootIds);
      if (discover) graph = graphApi.snapshot(repoId, projectRef, definitions);

      // Pipelines in other repos that run after (or consume) the post-merge pipelines; cached, refreshed in
      // the background because it needs org-wide Code Search.
      const xrepo = discover && settings.crossRepo !== false && graphApi.xrepo ? graphApi.xrepo : null;
      let xrepoState = null;
      const withCrossRepo = async (predicted) => {
        if (!xrepo || !graph) return predicted;
        const ups = predicted
          .filter((n) => n.phase === 'merge' && n.applies)
          .map((n) => ({
            id: n.definitionId,
            name: (definitions[n.definitionId] || graph.definitions[n.definitionId] || {}).name,
            project: projectRef,
            pushRepos: (graph.pushRepos && graph.pushRepos[n.definitionId]) || [],
            prRepoId: repoId,
          }))
          .filter((u) => u.name);
        if (!ups.length) return predicted;
        const ids = ups.map((u) => u.id);
        if (xrepo.load) await xrepo.load(ids);
        xrepo.ensure(ups);
        xrepoState = xrepo.snapshot(ids);
        const all = crossRepoLib.linksToNodes(xrepoState.links, repoId);
        // Disabled/paused pipelines elsewhere that merely watch the same repo are noise; count them instead.
        const extra = all.filter((n) => n.applies || (n.consumer && n.consumerEnabled));
        xrepoState.hiddenDisabled = all.length - extra.length;
        xrepoState.found = extra.length;
        for (const n of extra) {
          if (!definitions[n.definitionId]) definitions[n.definitionId] = { id: n.definitionId, name: n.external.name };
        }
        return [...predicted, ...extra];
      };
      let nodes = await withCrossRepo(await predict());
      const timelines = {};
      if (onPartial) onPartial(makeModel(nodes, [], timelines));

      // 3. One scoped runs query (reused from the early, hint-based request when it covers the same scope).
      const lookupIds = new Set([...rootIds, ...repoDefs.map((d) => d.id)]);
      for (const n of nodes) {
        if (!n.external || n.external.projectBase === ctx.projectBase) lookupIds.add(n.definitionId);
      }
      const created = Date.parse(pr.creationDate) || Date.now();
      const minTime = new Date(Math.max(created - 5 * 60 * 1000, Date.now() - MAX_LOOKBACK_MS)).toISOString();
      const policyRunIds = [...new Set(policies.map((p) => p.context && p.context.buildId).filter(Boolean))];
      const hintedIds = new Set(Array.isArray(h.lookupIds) ? h.lookupIds : []);
      const hintCovers =
        hintedRunsP && [...lookupIds].every((id) => hintedIds.has(id)) && Date.parse(h.minTime) <= Date.parse(minTime);
      let runs = hintCovers ? await hintedRunsP : null;
      if (!runs) {
        runs = lookupIds.size
          ? await client.getBuildsForDefinitions(ctx, [...lookupIds], minTime, 1000).catch((e) => {
              warnings.push(`Could not read runs: ${e.message}`);
              return [];
            })
          : [];
      }
      const freshHints = { projectId: project.id, repoId, lookupIds: [...lookupIds], minTime };
      const byId = new Map(runs.map((b) => [b.id, b]));
      const missingPolicyRuns = policyRunIds.filter((id) => !byId.has(id));
      if (missingPolicyRuns.length) {
        // Older than the lookback window or outside the scoped pipelines.
        for (const b of await client.getBuildsByIds(ctx, missingPolicyRuns).catch(() => [])) byId.set(b.id, b);
      }
      const allRuns = [...byId.values()];
      for (const b of allRuns) {
        if (b.definition && b.definition.name && !definitions[b.definition.id]) {
          definitions[b.definition.id] = { id: b.definition.id, name: b.definition.name, path: b.definition.path };
        }
      }

      const prBuilds = allRuns
        .filter((b) => b.sourceBranch === mergeRef || policyRunIds.includes(b.id))
        .map((b) => ({ ...b, _phase: 'pr' }));
      let grew = false;
      for (const b of prBuilds) {
        if (b.definition && triggerGraph.upstreamBuildId(b) == null && !rootIds.has(b.definition.id)) {
          rootIds.add(b.definition.id);
          grew = true;
        }
      }
      if (grew) nodes = await withCrossRepo(await predict());
      prBuilds.push(...follow(prBuilds, allRuns, 'pr'));

      const mergeBuilds = [];
      const ciNodes = nodes.filter((n) => n.ci);
      if (pr.status === 'completed' && ciNodes.length) {
        const closed = Date.parse(pr.closedDate) || Date.now();
        const mergeCommit = pr.lastMergeCommit && pr.lastMergeCommit.commitId;
        for (const n of ciNodes) {
          const ciRuns = allRuns
            .filter(
              (b) =>
                b.definition &&
                b.definition.id === n.definitionId &&
                b.sourceBranch === targetRef &&
                triggerGraph.upstreamBuildId(b) == null
            )
            .sort((a, b) => (Date.parse(a.queueTime) || 0) - (Date.parse(b.queueTime) || 0));
          const pick =
            ciRuns.find((b) => mergeCommit && b.sourceVersion === mergeCommit) ||
            ciRuns.find((b) => (Date.parse(b.queueTime) || 0) >= closed - 60 * 1000);
          if (pick) mergeBuilds.push({ ...pick, _phase: 'merge' });
        }
        mergeBuilds.push(...follow(mergeBuilds, allRuns, 'merge'));

        // Repo-commit links have no triggeredByBuild; the downstream run names the upstream build number
        // in its build number or CI commit message (e.g. "...2026.1118.1-6c7dac58-GSA-HelmChart-Official...").
        let linked = false;
        const notStarted = new Map();
        for (const n of nodes) {
          for (const dep of n.dependsOn || []) {
            if (!(dep.via || []).includes('repo-commit')) continue;
            const up = mergeBuilds.find((b) => b.definition && b.definition.id === dep.definitionId);
            if (!up || !up.buildNumber) continue;
            const upTime = Date.parse(up.queueTime) || 0;
            let matched = false;
            for (const b of allRuns) {
              if (!b.definition || b.definition.id !== n.definitionId || (Date.parse(b.queueTime) || 0) < upTime) continue;
              const msg = String((b.triggerInfo && b.triggerInfo['ci.message']) || '');
              if (!String(b.buildNumber || '').includes(up.buildNumber) && !msg.includes(up.buildNumber)) continue;
              matched = true;
              if (mergeBuilds.some((m) => m.id === b.id)) continue;
              mergeBuilds.push({ ...b, _phase: 'merge', triggeredByBuild: { id: up.id, definition: { id: up.definition.id } } });
              linked = true;
            }
            // The commit happens while the upstream runs; long after it finished, no run means this watcher's
            // branch filter didn't match what the upstream committed.
            const finished = up.status === 'completed' && Date.parse(up.finishTime);
            if (!matched && finished && Date.now() - finished > NOT_STARTED_GRACE_MS) {
              const branches = dep.branches && dep.branches.include && dep.branches.include.length ? ` (it watches ${dep.branches.include.join(', ')})` : '';
              notStarted.set(n.definitionId, `Not started by ${up.definition.name || 'the upstream'} #${up.buildNumber}${branches}`);
            }
          }
        }
        if (linked) mergeBuilds.push(...follow(mergeBuilds, allRuns, 'merge'));
        if (notStarted.size) {
          const startedDefs = new Set(mergeBuilds.map((b) => b.definition && b.definition.id));
          nodes = nodes.map((n) =>
            notStarted.has(n.definitionId) && !startedDefs.has(n.definitionId)
              ? { ...n, applies: false, reason: notStarted.get(n.definitionId) }
              : n
          );
        }
      }

      const builds = [...prBuilds, ...mergeBuilds];
      const nodeIds = new Set();
      for (const n of nodes) {
        nodeIds.add(n.definitionId);
        for (const d of n.dependsOn) nodeIds.add(d.definitionId);
      }
      await fillNames(nodeIds);

      // 4. Statuses are complete; stages follow, painted as each run's timeline arrives.
      let model = makeModel(nodes, builds, timelines);
      model.hints = freshHints;
      if (!settings.showStages) return model;
      if (onPartial) onPartial(model);
      let pending = null;
      const repaint = () => {
        if (!onPartial || pending) return;
        pending = setTimeout(() => {
          pending = null;
          const m = makeModel(nodes, builds, timelines);
          m.hints = freshHints;
          onPartial(m);
        }, 100);
      };
      await fetchTimelines(ctx, model.entries, timelines, repaint);
      if (pending) {
        clearTimeout(pending);
        pending = null;
      }
      model = makeModel(nodes, builds, timelines);
      model.hints = freshHints;
      return model;
    }

    return { collect };
  }

  const api = { createCollector };
  root.DWMP = root.DWMP || {};
  root.DWMP.collector = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
