(function (root) {
  'use strict';

  const S = Object.freeze({
    NOT_RUN: 'notRun',
    QUEUED: 'queued',
    RUNNING: 'running',
    SUCCEEDED: 'succeeded',
    PARTIAL: 'partiallySucceeded',
    FAILED: 'failed',
    CANCELED: 'canceled',
    EXPIRED: 'expired',
    SKIPPED: 'skipped',
    NOT_APPLICABLE: 'notApplicable',
    UNKNOWN: 'unknown',
  });

  const LABELS = Object.freeze({
    notRun: 'Not yet run',
    queued: 'Queued',
    running: 'Running',
    succeeded: 'Succeeded',
    partiallySucceeded: 'Partially succeeded',
    failed: 'Failed',
    canceled: 'Canceled',
    expired: 'Expired (re-queue needed)',
    skipped: 'Skipped',
    notApplicable: 'Will not run for this PR',
    unknown: 'Unknown',
  });

  const PHASES = Object.freeze({ pr: 0, merge: 1 });
  const MERGE_PENDING = 'PR merge';

  const DONE_OK = new Set([S.SUCCEEDED, S.PARTIAL]);
  const ACTIVE = new Set([S.QUEUED, S.RUNNING]);
  const BLOCKING_UPSTREAM = new Set([S.FAILED, S.CANCELED, S.EXPIRED, S.NOT_APPLICABLE, S.SKIPPED]);

  const keyOf = (phase, defId) => `${phase}:${defId}`;

  function time(s) {
    const t = s ? Date.parse(s) : NaN;
    return Number.isNaN(t) ? null : t;
  }

  function upstreamBuildId(build) {
    const tg = root.DWMP && root.DWMP.triggerGraph;
    if (tg) return tg.upstreamBuildId(build);
    return build && build.triggeredByBuild && build.triggeredByBuild.id != null ? Number(build.triggeredByBuild.id) : null;
  }

  function stateFromBuild(build) {
    if (!build) return S.NOT_RUN;
    switch (build.status) {
      case 'notStarted':
      case 'postponed':
        return S.QUEUED;
      case 'inProgress':
      case 'cancelling':
        return S.RUNNING;
      case 'completed':
        switch (build.result) {
          case 'succeeded': return S.SUCCEEDED;
          case 'partiallySucceeded': return S.PARTIAL;
          case 'failed': return S.FAILED;
          case 'canceled': return S.CANCELED;
          default: return S.UNKNOWN;
        }
      default:
        return S.UNKNOWN;
    }
  }

  /** Build-validation policy evaluation status -> run state (used until the run itself is fetched). */
  function stateFromPolicy(status) {
    switch (status) {
      case 'approved': return S.SUCCEEDED;
      case 'rejected':
      case 'broken': return S.FAILED;
      case 'running': return S.RUNNING;
      case 'queued': return S.QUEUED;
      case 'notApplicable': return S.NOT_APPLICABLE;
      default: return S.UNKNOWN;
    }
  }

  function stateFromRecord(rec) {
    switch (rec && rec.state) {
      case 'pending': return S.NOT_RUN;
      case 'inProgress': return S.RUNNING;
      case 'completed':
        switch (rec.result) {
          case 'succeeded': return S.SUCCEEDED;
          case 'succeededWithIssues': return S.PARTIAL;
          case 'failed': return S.FAILED;
          case 'canceled':
          case 'abandoned': return S.CANCELED;
          case 'skipped': return S.SKIPPED;
          default: return S.UNKNOWN;
        }
      default:
        return S.UNKNOWN;
    }
  }

  function stagesFromTimeline(records) {
    if (!Array.isArray(records)) return [];
    const stages = records
      .filter((r) => r && r.type === 'Stage')
      .sort((a, b) => (a.order || 0) - (b.order || 0))
      .map((r) => ({
        id: r.id,
        name: r.name || r.identifier || 'Stage',
        identifier: r.identifier || r.name || null,
        state: stateFromRecord(r),
        startTime: r.startTime || null,
        finishTime: r.finishTime || null,
      }));
    // Single-stage YAML pipelines get an implicit "__default" stage; it adds no information.
    if (stages.length === 1 && /^__default$/i.test(stages[0].name)) return [];
    return stages;
  }

  function betterPolicy(candidate, current) {
    if (!!candidate.buildId !== !!current.buildId) return !!candidate.buildId;
    return current.status === 'notApplicable' && candidate.status !== 'notApplicable';
  }

  function safeHttps(url) {
    return typeof url === 'string' && /^https:\/\//i.test(url) ? url : null;
  }

  function compareEntries(a, b) {
    const pa = PHASES[a.phase] || 0;
    const pb = PHASES[b.phase] || 0;
    if (pa !== pb) return pa - pb;
    const naA = a.state === S.NOT_APPLICABLE ? 1 : 0;
    const naB = b.state === S.NOT_APPLICABLE ? 1 : 0;
    if (naA !== naB) return naA - naB;
    const ta = a.build && a.build.queueTime ? time(a.build.queueTime) : null;
    const tb = b.build && b.build.queueTime ? time(b.build.queueTime) : null;
    if (ta !== null || tb !== null) {
      if (ta === null) return 1;
      if (tb === null) return -1;
      if (ta !== tb) return ta - tb;
    }
    if ((a._depth || 0) !== (b._depth || 0)) return (a._depth || 0) - (b._depth || 0);
    if (a.required !== b.required) return a.required ? -1 : 1;
    return a.name.localeCompare(b.name) || a.definitionId - b.definitionId;
  }

  /** Longest dependency chain above each entry, so unstarted pipelines are listed level by level. */
  function assignDepths(list, byKey) {
    const visiting = new Set();
    const depth = (e) => {
      if (e._depth != null) return e._depth;
      if (visiting.has(e.key)) return 0;
      visiting.add(e.key);
      let d = 0;
      for (const k of e.dependsOn) {
        const up = byKey.get(k);
        if (up && up !== e) d = Math.max(d, depth(up) + 1);
      }
      visiting.delete(e.key);
      e._depth = d;
      return d;
    };
    list.forEach(depth);
  }

  /** Topological order by dependsOn, ties broken by compareEntries; cycles broken deterministically. */
  function orderEntries(list) {
    const byKey = new Map(list.map((e) => [e.key, e]));
    assignDepths(list, byKey);
    const indegree = new Map();
    const children = new Map();
    for (const e of list) {
      const deps = [...new Set(e.dependsOn)].filter((d) => d !== e.key && byKey.has(d));
      indegree.set(e.key, deps.length);
      for (const d of deps) {
        if (!children.has(d)) children.set(d, []);
        children.get(d).push(e.key);
      }
    }

    const placed = new Set();
    const out = [];
    let ready = list.filter((e) => indegree.get(e.key) === 0);

    while (out.length < list.length) {
      ready = ready.filter((e) => !placed.has(e.key));
      if (ready.length === 0) {
        const rest = list.filter((e) => !placed.has(e.key)).sort(compareEntries);
        ready.push(rest[0]);
      }
      ready.sort(compareEntries);
      const e = ready.shift();
      placed.add(e.key);
      out.push(e);
      for (const c of children.get(e.key) || []) {
        indegree.set(c, indegree.get(c) - 1);
        if (indegree.get(c) <= 0 && !placed.has(c)) ready.push(byKey.get(c));
      }
    }
    return out;
  }

  function stagesSatisfied(upstream, stageNames) {
    if (!stageNames || !stageNames.length || !upstream.stages.length) return false;
    return stageNames.every((n) => {
      const st = upstream.stages.find(
        (s) => String(s.identifier || '').toLowerCase() === n.toLowerCase() || s.name.toLowerCase() === n.toLowerCase()
      );
      return st && DONE_OK.has(st.state);
    });
  }

  /** A downstream pipeline is triggered by ANY of its upstream resources, so dependencies are OR-ed. */
  function annotateProgress(list, pr) {
    const byKey = new Map(list.map((e) => [e.key, e]));
    for (const e of list) {
      e.upNext = false;
      e.blockedBy = [];
      e.waitingOn = [];
      if (e.state !== S.NOT_RUN) continue;
      const deps = e.triggers
        .filter((t) => t.applies !== false)
        .map((t) => ({ t, up: byKey.get(t.key) }))
        .filter((x) => x.up);
      if (!deps.length) {
        if (e.phase === 'merge' && pr.status !== 'completed') e.waitingOn = [MERGE_PENDING];
        else e.upNext = true;
        continue;
      }
      const satisfied = (x) => DONE_OK.has(x.up.state) || stagesSatisfied(x.up, x.t.stages);
      if (deps.some(satisfied)) {
        e.upNext = true;
        continue;
      }
      const blocked = deps.filter((x) => BLOCKING_UPSTREAM.has(x.up.state));
      if (blocked.length === deps.length) e.blockedBy = blocked.map((x) => x.up.name);
      else e.waitingOn = deps.filter((x) => !BLOCKING_UPSTREAM.has(x.up.state)).map((x) => x.up.name);
    }
  }

  function summarize(list, pr) {
    const counts = {};
    for (const v of Object.values(S)) counts[v] = 0;
    for (const e of list) counts[e.state] = (counts[e.state] || 0) + 1;

    const required = list.filter((e) => e.required);
    let overall;
    if (required.some((e) => e.state === S.FAILED || e.state === S.CANCELED)) overall = S.FAILED;
    else if (list.some((e) => ACTIVE.has(e.state))) overall = S.RUNNING;
    else if (required.some((e) => !DONE_OK.has(e.state) && e.state !== S.NOT_APPLICABLE)) overall = S.NOT_RUN;
    else if (list.some((e) => e.state === S.FAILED)) overall = S.PARTIAL;
    else overall = S.SUCCEEDED;

    // Before the PR merges, nothing in the after-merge phase can start, so it should not drive fast polling.
    const waitingForMerge = (e) => e.phase === 'merge' && pr.status !== 'completed';
    return {
      total: list.length,
      counts,
      overall,
      requiredOutstanding: required.filter((e) => !DONE_OK.has(e.state) && e.state !== S.NOT_APPLICABLE).length,
      anyActive: list.some(
        (e) => ACTIVE.has(e.state) || (e.state === S.NOT_RUN && !e.blockedBy.length && !waitingForMerge(e))
      ),
    };
  }

  function buildView(b, projectBase) {
    if (!b) return null;
    return {
      id: b.id,
      number: b.buildNumber || String(b.id),
      queueTime: b.queueTime || null,
      startTime: b.startTime || null,
      finishTime: b.finishTime || null,
      sourceVersion: b.sourceVersion || null,
      sourceBranch: b.sourceBranch || null,
      reason: b.reason || null,
      url: safeHttps(b._links && b._links.web && b._links.web.href) || `${projectBase}/_build/results?buildId=${b.id}`,
    };
  }

  /**
   * Builds the ordered view model. Entries are keyed by phase + pipeline, so a pipeline that runs both
   * for the PR and after merge appears once in each phase.
   * input: { pr, mergeRef, policies, builds, definitions, timelines, graph, projectBase, now }
   *   pr                     { status, targetRefName, targetBranch, lastMergeCommitId }
   *   builds                 runs, each tagged `_phase` ('pr' default, or 'merge')
   *   definitions            { [definitionId]: { name } }
   *   timelines              { [buildId]: timelineRecords[] }
   *   graph.nodes            predicted pipelines: triggerGraph.expand()/ciRoots() output (with `phase`)
   */
  function buildModel(input) {
    const {
      pr = {},
      mergeRef = null,
      policies = [],
      builds = [],
      definitions = {},
      timelines = {},
      graph = null,
      projectBase = '',
      now = Date.now(),
    } = input || {};

    const allBuilds = builds.filter(Boolean);
    const phaseOf = (b) => b._phase || 'pr';
    const buildsById = new Map(allBuilds.map((b) => [b.id, b]));
    const buildsByKey = new Map();
    for (const b of allBuilds.slice().sort((a, c) => (time(c.queueTime) || 0) - (time(a.queueTime) || 0))) {
      const id = b.definition && b.definition.id;
      if (id == null) continue;
      const k = keyOf(phaseOf(b), id);
      if (!buildsByKey.has(k)) buildsByKey.set(k, []);
      buildsByKey.get(k).push(b);
    }

    const entries = new Map();
    const ensure = (phase, defId) => {
      const k = keyOf(phase, defId);
      if (!entries.has(k)) {
        entries.set(k, {
          key: k,
          phase,
          definitionId: defId,
          policyName: null,
          required: false,
          manual: false,
          sources: new Set(),
          triggers: new Map(),
          policy: null,
          node: null,
          ci: null,
        });
      }
      return entries.get(k);
    };
    const addTrigger = (e, upId, info) => {
      if (upId === e.definitionId) return;
      const k = keyOf(e.phase, upId);
      const t = e.triggers.get(k) || { key: k, definitionId: upId, via: [], stages: [], tags: [], applies: true };
      for (const v of info.via || []) if (!t.via.includes(v)) t.via.push(v);
      t.stages = [...new Set([...t.stages, ...(info.stages || [])])];
      t.tags = [...new Set([...t.tags, ...(info.tags || [])])];
      if (info.viaRepo) t.viaRepo = info.viaRepo;
      if (info.branches) t.branches = info.branches;
      if (info.applies === false && !t.via.includes('observed')) t.applies = false;
      if (info.applies !== false) t.applies = true;
      e.triggers.set(k, t);
    };

    for (const p of policies) {
      const cfg = (p && p.configuration) || {};
      const settings = cfg.settings || {};
      const defId = Number(settings.buildDefinitionId);
      if (!Number.isFinite(defId) || cfg.isEnabled === false) continue;
      const e = ensure('pr', defId);
      e.sources.add('policy');
      if (cfg.isBlocking) e.required = true;
      if (settings.manualQueueOnly) e.manual = true;
      if (settings.displayName && !e.policyName) e.policyName = settings.displayName;
      const ctx = p.context || {};
      const cand = { status: p.status, buildId: ctx.buildId || null, isExpired: !!ctx.isExpired };
      if (!e.policy || betterPolicy(cand, e.policy)) e.policy = cand;
    }

    for (const list of buildsByKey.values()) {
      for (const b of list) {
        const phase = phaseOf(b);
        const upId = upstreamBuildId(b);
        const up = upId != null ? buildsById.get(upId) : null;
        if (up && up.definition && phaseOf(up) === phase) {
          const e = ensure(phase, b.definition.id);
          e.sources.add('triggered');
          addTrigger(e, up.definition.id, { via: ['observed'] });
        } else if (phase === 'merge') {
          ensure(phase, b.definition.id).sources.add('ci');
        } else if (!mergeRef || b.sourceBranch === mergeRef) {
          ensure(phase, b.definition.id).sources.add('pr-branch');
        }
      }
    }

    for (const n of (graph && graph.nodes) || []) {
      const e = ensure(n.phase || 'pr', n.definitionId);
      e.sources.add(n.ci ? 'ci' : 'downstream');
      if (n.ci) e.ci = n.ci;
      if (!e.node || (n.applies && !e.node.applies)) e.node = n;
      for (const d of n.dependsOn || []) addTrigger(e, d.definitionId, d);
    }

    const list = [];
    for (const e of entries.values()) {
      const def = definitions[e.definitionId] || null;
      const anyBuild = (buildsByKey.get(e.key) || [])[0] || null;
      const name =
        (def && def.name) || e.policyName || (anyBuild && anyBuild.definition && anyBuild.definition.name) || `Pipeline ${e.definitionId}`;
      const sources = [...e.sources];
      const provisionalBuild = (e.policy && e.policy.buildId && buildsById.get(e.policy.buildId)) || anyBuild;
      const willNotRun =
        !provisionalBuild &&
        ((e.policy && e.policy.status === 'notApplicable') ||
          (e.node && !e.node.applies && !e.sources.has('policy') && !e.sources.has('triggered')) ||
          (e.phase === 'merge' && pr.status === 'abandoned'));
      list.push({
        key: e.key,
        phase: e.phase,
        definitionId: e.definitionId,
        name,
        required: e.required,
        manual: e.manual,
        source: ['policy', 'pr-branch', 'ci', 'triggered', 'downstream'].find((s) => sources.includes(s)) || 'unknown',
        sources,
        ci: e.ci,
        triggers: [...e.triggers.values()],
        dependsOn: [...e.triggers.values()].filter((t) => t.applies !== false).map((t) => t.key),
        _e: e,
        // Provisional state/run used only for ordering; replaced below.
        state: willNotRun ? S.NOT_APPLICABLE : null,
        build: buildView(provisionalBuild, projectBase),
      });
    }

    const ordered = orderEntries(list);
    const byKey = new Map(ordered.map((x) => [x.key, x]));

    for (const x of ordered) {
      const e = x._e;
      const candidates = buildsByKey.get(x.key) || [];
      let build = null;
      let previousBuild = null;

      if (e.policy && e.policy.buildId) build = buildsById.get(e.policy.buildId) || null;
      if (!build && x.triggers.length && !e.sources.has('policy')) {
        // Only a run triggered by the *current* upstream run counts; older ones belong to earlier iterations.
        const currentUp = new Set(
          x.triggers.map((t) => byKey.get(t.key)).filter((u) => u && u._buildId).map((u) => u._buildId)
        );
        build =
          candidates.find((b) => currentUp.has(upstreamBuildId(b))) ||
          candidates.find((b) => upstreamBuildId(b) == null && mergeRef && b.sourceBranch === mergeRef) ||
          null;
        if (!build) previousBuild = candidates[0] || null;
      }
      if (!build && !previousBuild) build = candidates[0] || null;
      // Policy evaluations carry the run id and a status, so the run can be shown before it is fetched.
      const policyRunId = !build && e.policy && e.policy.buildId ? e.policy.buildId : null;
      x._buildId = build ? build.id : policyRunId;

      let state;
      let lastResult = null;
      let reason = null;
      if (build || policyRunId) {
        state = build ? stateFromBuild(build) : stateFromPolicy(e.policy.status);
        if (e.policy && e.policy.isExpired && !ACTIVE.has(state)) {
          lastResult = state;
          state = S.EXPIRED;
        }
      } else if (e.policy && e.policy.status === 'notApplicable') {
        state = S.NOT_APPLICABLE;
        reason = 'Excluded by the policy path filter';
      } else if (e.node && !e.node.applies && !e.sources.has('policy') && !e.sources.has('triggered')) {
        state = S.NOT_APPLICABLE;
        reason = e.node.reason;
      } else if (e.phase === 'merge' && pr.status === 'abandoned') {
        state = S.NOT_APPLICABLE;
        reason = 'PR was abandoned';
      } else {
        state = S.NOT_RUN;
      }

      x.state = state;
      x.stateLabel = LABELS[state];
      x.lastResult = lastResult;
      x.reason = reason;
      x.build = buildView(build, projectBase) ||
        (policyRunId
          ? { id: policyRunId, number: String(policyRunId), queueTime: null, startTime: null, finishTime: null,
              sourceVersion: null, sourceBranch: mergeRef, reason: 'pullRequest',
              url: `${projectBase}/_build/results?buildId=${policyRunId}` }
          : null);
      x.previousBuild = buildView(previousBuild, projectBase);
      x.expectedBranch = e.node ? e.node.branch : null;
      x.stale = !!(
        build &&
        pr.lastMergeCommitId &&
        build.sourceVersion &&
        mergeRef &&
        build.sourceBranch === mergeRef &&
        build.sourceVersion !== pr.lastMergeCommitId &&
        !ACTIVE.has(state)
      );
      x.definitionUrl = `${(e.node && e.node.external && e.node.external.projectBase) || projectBase}/_build?definitionId=${x.definitionId}`;
      x.external = e.node && e.node.external ? { project: e.node.external.project, repo: e.node.external.repo } : null;
      x.consumer = !!(e.node && e.node.consumer);
      x.buildUrl = x.build ? x.build.url : null;
      x.url = x.buildUrl || x.definitionUrl;
      x.stages = x._buildId ? stagesFromTimeline(timelines[x._buildId]) : [];
      for (const t of x.triggers) {
        const up = byKey.get(t.key);
        t.name = up ? up.name : (definitions[t.definitionId] && definitions[t.definitionId].name) || `Pipeline ${t.definitionId}`;
      }
    }
    for (const x of ordered) {
      delete x._e;
      delete x._buildId;
      delete x._depth;
    }

    annotateProgress(ordered, pr);
    return { pr, entries: ordered, summary: summarize(ordered, pr), generatedAt: now };
  }

  const api = {
    STATES: S,
    LABELS,
    MERGE_PENDING,
    stateFromBuild,
    stateFromRecord,
    stagesFromTimeline,
    buildModel,
  };
  root.DWMP = root.DWMP || {};
  root.DWMP.statusModel = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
