(function (root) {
  'use strict';

  const DEFINITIONS_TTL_MS = 60 * 60 * 1000;
  const CONCURRENCY = 6;
  const CACHE_VERSION = 4;
  const MAX_TEMPLATE_FILES = 80;
  // Past this many file reads in one scan, read slowly so large repos don't trip ADO's per-user rate limit.
  const FAST_FILE_READS = 500;
  const SLOW_CONCURRENCY = 2;
  const SLOW_GAP_MS = 500;
  // Large repos: the default branch moves constantly, so reuse the last full scan for an hour instead of
  // re-reading every file each time the head changes. New pipelines are still read when they appear.
  const LARGE_REPO_REUSE_MS = 60 * 60 * 1000;
  const SAVE_EVERY = 50;

  const isDisabled = (d) => d.queueStatus === 'disabled' || d.queueStatus === 2;

  async function pool(items, limit, worker) {
    let i = 0;
    const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        await worker(items[idx], idx);
      }
    });
    await Promise.all(runners);
  }

  /**
   * Compact definition summary. ciMode:
   *   'yaml'     CI trigger comes from the YAML file
   *   'override' CI trigger defined on the definition (classic, or "override YAML trigger" in the UI)
   *   'none'     no CI trigger on the definition
   */
  function summarizeDefinition(d) {
    const process = d.process || {};
    const repo = d.repository || {};
    const isYaml = process.type === 2 || !!process.yamlFilename;
    const triggers = Array.isArray(d.triggers) ? d.triggers : [];
    const ci = triggers.filter((t) => t && t.triggerType === 'continuousIntegration');
    const override = ci.find((t) => t.settingsSourceType !== 2 || !isYaml);
    return {
      id: d.id,
      name: d.name,
      path: d.path || '\\',
      queueStatus: d.queueStatus || 'enabled',
      isYaml,
      yamlPath: isYaml ? process.yamlFilename || null : null,
      repoId: repo.id || null,
      repoType: repo.type || null,
      defaultBranch: repo.defaultBranch || null,
      triggersKnown: Array.isArray(d.triggers),
      ciMode: ci.length === 0 ? 'none' : override ? 'override' : 'yaml',
      ciOverride: override
        ? { branchFilters: override.branchFilters || [], pathFilters: override.pathFilters || [], batch: !!override.batchChanges }
        : null,
      classicTriggers: isYaml
        ? []
        : triggers
            .filter((t) => t && t.triggerType === 'buildCompletion' && t.definition && t.definition.id != null)
            .map((t) => ({ definitionId: t.definition.id, branchFilters: t.branchFilters || [] })),
    };
  }

  /**
   * Maintains the trigger graph for one repository (the PR's repo): the pipeline definitions whose YAML
   * lives there (refreshed hourly) and each file's CI + pipeline-completion triggers, re-read only when the
   * repo's default-branch head moves (large repos: at most hourly). Scans are paced, saved as they go, and
   * resumed if the page is closed or ADO throttles us mid-scan.
   * storage: { get(key) -> Promise<value|undefined>, set(key, value) -> Promise }
   * options (tests): fastFileReads, sleep(ms)
   */
  function createGraphService({ client, triggerGraph, yamlLib, storage, now, fastFileReads, sleep }) {
    const clock = now || (() => Date.now());
    const fastReads = fastFileReads == null ? FAST_FILE_READS : fastFileReads;
    const pause = sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    const scopes = new Map();

    function stateFor(ctx, repoId) {
      const key = `dwmp:graph:v${CACHE_VERSION}:${ctx.projectBase.toLowerCase()}|${String(repoId).toLowerCase()}`;
      if (!scopes.has(key)) scopes.set(key, { key, repoId, data: null, loaded: false, building: null, progress: null });
      return scopes.get(key);
    }

    async function load(st) {
      if (st.loaded) return;
      st.loaded = true;
      try {
        const v = storage ? await storage.get(st.key) : null;
        if (v && v.version === CACHE_VERSION) st.data = v;
      } catch (_) {
        // Cache is an optimization only.
      }
    }

    async function save(st) {
      if (!storage || !st.data) return;
      try {
        const files = {};
        for (const [p, f] of Object.entries(st.data.files || {})) if (f) files[p] = f;
        await storage.set(st.key, { ...st.data, files });
      } catch (_) {
        // Ignore quota/storage errors; the in-memory graph still works.
      }
    }

    function ciTriggersFor(data) {
      const defs = Object.values(data.defs || {});
      // If the definitions list carried no trigger info at all, fall back to the YAML for every pipeline.
      const triggerInfoMissing = !defs.some((d) => d.triggersKnown && d.ciMode !== 'none');
      const out = {};
      for (const d of defs) {
        if (d.ciMode === 'override' && d.ciOverride) {
          out[d.id] = {
            branches: triggerGraph.classicBranchFilter(d.ciOverride.branchFilters),
            paths: triggerGraph.classicBranchFilter(d.ciOverride.pathFilters),
            batch: d.ciOverride.batch,
          };
        } else if (d.isYaml && (d.ciMode === 'yaml' || triggerInfoMissing)) {
          const parsed = data.files[triggerGraph.resolveTemplatePath('/', d.yamlPath)];
          if (parsed && parsed.ci) out[d.id] = parsed.ci;
        }
      }
      return out;
    }

    /**
     * Current graph (possibly partial while a scan is running), or null before the first scan.
     * extraDefinitions: { [id]: { id, name, path } } for pipelines outside the repo (e.g. the PR's
     * policy pipelines) so `source:` names in the repo's YAML can be resolved to them.
     */
    function snapshot(ctx, repoId, project, extraDefinitions) {
      const st = stateFor(ctx, repoId);
      if (!st.data) return null;
      const definitions = {};
      for (const [id, d] of Object.entries(extraDefinitions || {})) {
        definitions[id] = { id: d.id, name: d.name, path: d.path || '\\', external: true, queueStatus: 'enabled' };
      }
      Object.assign(definitions, st.data.defs);
      const yamlTriggers = {};
      for (const d of Object.values(st.data.defs)) {
        const parsed = d.isYaml && d.yamlPath ? st.data.files[normPath(d.yamlPath)] : null;
        if (parsed) yamlTriggers[d.id] = parsed.pipelineTriggers;
      }
      const edges = triggerGraph.buildEdges({ definitions, yamlTriggers, project });
      return {
        definitions,
        edges,
        ciTriggers: ciTriggersFor(st.data),
        pushRepos: pushReposFor(st.data),
        progress: st.progress,
        builtAt: st.data.defsAt,
      };
    }

    const normPath = (p) => triggerGraph.resolveTemplatePath('/', p);

    /**
     * Repos each pipeline can push to: aliases checked out with persistCredentials in the pipeline or any
     * same-repo template it includes, resolved through the pipeline's resources.repositories.
     */
    function pushReposFor(data) {
      const out = {};
      const files = data.files || {};
      for (const d of Object.values(data.defs || {})) {
        if (!d.isYaml || !d.yamlPath) continue;
        const rootKey = normPath(d.yamlPath);
        const root = files[rootKey];
        if (!root || !root.repoResources) continue;
        const aliases = new Set();
        const seen = new Set();
        const queue = [rootKey];
        while (queue.length && seen.size < MAX_TEMPLATE_FILES) {
          const key = queue.shift();
          if (seen.has(key)) continue;
          seen.add(key);
          const f = files[key];
          if (!f) continue;
          for (const a of f.pushCheckouts || []) aliases.add(a);
          for (const t of f.templateRefs || []) {
            if (!t.repo || t.repo === 'self') queue.push(triggerGraph.resolveTemplatePath(key, t.path));
          }
        }
        const repos = [];
        for (const a of aliases) {
          const r = root.repoResources.find((x) => x.alias === a);
          if (r && r.name && (!r.type || /^git$/i.test(r.type))) repos.push({ alias: a, name: r.name });
        }
        if (repos.length) out[d.id] = repos;
      }
      return out;
    }

    async function scanYaml(ctx, st, onProgress) {
      const data = st.data;
      const roots = new Set();
      let branch = null;
      for (const d of Object.values(data.defs)) {
        // Disabled pipelines never run, so their triggers don't matter; skipping them saves reads.
        if (!d.isYaml || !d.yamlPath || d.repoType !== 'TfsGit' || isDisabled(d)) continue;
        roots.add(normPath(d.yamlPath));
        branch = branch || d.defaultBranch;
      }
      if (!branch || !roots.size) {
        data.files = {};
        data.complete = true;
        return;
      }

      const head = await client.getBranchHead(ctx, st.repoId, branch).catch(() => null);
      const sameBranch = data.branch === branch;
      const sameHead = !!head && sameBranch && data.head === head;
      const resume = sameBranch && data.complete === false;
      const recentLarge =
        sameBranch && roots.size > fastReads && clock() - (data.scannedAt || 0) < LARGE_REPO_REUSE_MS;
      const reuse = sameHead || resume || recentLarge;
      if (!reuse) data.scanStartedAt = clock();
      const prev = data.files || {};
      const files = {};
      data.files = files;
      data.head = head;
      data.branch = branch;
      data.complete = false;

      st.progress = { done: 0, total: roots.size, slow: false };
      const report = (force) => {
        if (onProgress && (force || st.progress.done % 10 === 0 || st.progress.done === st.progress.total)) {
          onProgress({ ...st.progress });
        }
      };
      report(true);

      // Reads past `fastReads` drop to SLOW_CONCURRENCY with a gap between requests. Reads are counted
      // when a slot is reserved so the lower limit applies immediately.
      let reads = 0;
      let active = 0;
      let failed = 0;
      const waiters = [];
      const limit = () => (reads >= fastReads ? SLOW_CONCURRENCY : CONCURRENCY);
      async function acquire() {
        while (active >= limit()) await new Promise((resolve) => waiters.push(resolve));
        active++;
        return reads++;
      }
      function release() {
        active--;
        const next = waiters.shift();
        if (next) next();
      }

      const attempted = new Set();
      const readOne = async (p) => {
        if (attempted.has(p)) return;
        attempted.add(p);
        if (reuse && prev[p]) {
          files[p] = prev[p];
        } else {
          files[p] = null;
          const n = await acquire();
          try {
            if (n >= fastReads) {
              if (!st.progress.slow) {
                st.progress.slow = true;
                report(true);
              }
              await pause(SLOW_GAP_MS);
            }
            const text = await client.getRepoText(ctx, st.repoId, p, branch);
            files[p] = text == null ? { pipelineTriggers: [], ci: null, missing: true } : triggerGraph.parsePipelineYaml(text, yamlLib);
          } catch (_) {
            // Left unread (not cached) so the next scan retries it.
            delete files[p];
            failed++;
          } finally {
            release();
          }
          if (reads % SAVE_EVERY === 0) save(st);
        }
        st.progress.done++;
        report(false);
      };

      // Pipeline files first, then the same-repo templates they include (needed to see checkout steps).
      let level = [...roots];
      while (level.length && Object.keys(files).length < MAX_TEMPLATE_FILES + roots.size) {
        await pool(level, CONCURRENCY, readOne);
        const next = new Set();
        for (const p of level) {
          for (const t of (files[p] && files[p].templateRefs) || []) {
            if (t.repo && t.repo !== 'self') continue;
            const tp = triggerGraph.resolveTemplatePath(p, t.path);
            if (!attempted.has(tp)) next.add(tp);
          }
        }
        level = [...next];
        st.progress.total += level.length;
      }

      data.complete = failed === 0;
      if (data.complete) {
        // Only a scan that read current files counts as fresh; reusing a day-old scan after the head moved
        // must not extend its lifetime.
        const staleReuse = recentLarge && !sameHead && !resume;
        if (sameHead) data.scannedAt = clock();
        else if (!staleReuse) data.scannedAt = data.scanStartedAt || clock();
      }
    }

    async function build(ctx, st, onProgress) {
      const t = clock();
      if (!st.data) st.data = { version: CACHE_VERSION, defs: {}, defsAt: 0, files: {}, head: null, branch: null };
      const data = st.data;
      const defsFresh = t - (data.defsAt || 0) <= DEFINITIONS_TTL_MS;
      // A scan cut short (tab closed, throttled) resumes even while the definitions list is still fresh.
      if (defsFresh && data.complete !== false) return false;
      if (!defsFresh) {
        const list = await client.listDefinitionsForRepo(ctx, st.repoId);
        data.defs = {};
        for (const d of list) data.defs[d.id] = summarizeDefinition(d);
        data.defsAt = t;
      }
      await scanYaml(ctx, st, onProgress);
      st.progress = null;
      await save(st);
      return true;
    }

    /**
     * Ensures the repo's graph is fresh. Returns a promise; calls onUpdate(changed) when a refresh finishes.
     * onProgress({done,total}) reports YAML scan progress.
     */
    function ensure(ctx, repoId, { onProgress, onUpdate, onError } = {}) {
      const st = stateFor(ctx, repoId);
      if (st.building) return st.building;
      st.building = (async () => {
        try {
          await load(st);
          const changed = await build(ctx, st, onProgress);
          if (onUpdate) onUpdate(changed);
        } catch (e) {
          st.progress = null;
          if (onError) onError(e);
        } finally {
          st.building = null;
        }
      })();
      return st.building;
    }

    async function loadCached(ctx, repoId) {
      await load(stateFor(ctx, repoId));
    }

    return { ensure, snapshot, loadCached };
  }

  const api = { createGraphService, summarizeDefinition };
  root.DWMP = root.DWMP || {};
  root.DWMP.graphService = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
