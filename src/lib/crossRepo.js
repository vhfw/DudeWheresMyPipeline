(function (root) {
  'use strict';

  /*
   * Finds pipelines in OTHER repos that run (or use artifacts) after the PR's post-merge pipelines:
   *   repoCommit  - the upstream pipeline can push to repo R (checkout with persistCredentials) and a
   *                 pipeline elsewhere has a `resources.repositories` trigger on R (e.g. a version-tracker
   *                 repo that a release script commits to)
   *   completion  - a pipeline elsewhere has `resources.pipelines` with a trigger on the upstream pipeline
   *   consumer    - a pipeline elsewhere declares the upstream as a pipeline resource with `trigger: none`
   *                 (uses its artifacts but is not started automatically)
   * Uses org-wide Code Search (~7 s in msazure), so results are cached per upstream pipeline for a day.
   */

  const TTL_MS = 24 * 60 * 60 * 1000;
  const ERROR_TTL_MS = 10 * 60 * 1000;
  const CONCURRENCY = 6;
  const CACHE_VERSION = 1;

  async function pool(items, limit, worker) {
    let i = 0;
    await Promise.all(
      Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (i < items.length) await worker(items[i++]);
      })
    );
  }

  const lower = (s) => String(s || '').toLowerCase();
  const leaf = (s) => String(s || '').split(/[\\/]/).filter(Boolean).pop() || '';

  function signature(u) {
    return JSON.stringify([u.name, (u.pushRepos || []).map((r) => lower(r.name)).sort()]);
  }

  /**
   * client:     ADO client (getRepoText, listDefinitionsForRepo)
   * searchCode: async (ctx, body) => code search response ({ count, results }); throws on failure
   * storage:    { get(key), set(key, value) }
   */
  function createCrossRepoService({ client, searchCode, triggerGraph, yamlLib, storage, now }) {
    const clock = now || (() => Date.now());
    const mem = new Map();
    const running = new Set();
    let lastError = null;

    const keyOf = (ctx, id) => `dwmp:xrepo:v${CACHE_VERSION}:${ctx.projectBase.toLowerCase()}|${id}`;

    async function load(ctx, ids) {
      if (!storage) return;
      await Promise.all(
        ids.map(async (id) => {
          const k = keyOf(ctx, id);
          if (mem.has(k)) return;
          try {
            const v = await storage.get(k);
            if (v && v.links) mem.set(k, v);
          } catch (_) {
            // cache only
          }
        })
      );
    }

    /** Cached links for the given upstream ids. */
    function snapshot(ctx, ids) {
      const links = [];
      let pending = false;
      for (const id of ids) {
        const e = mem.get(keyOf(ctx, id));
        if (!e) pending = true;
        else links.push(...e.links);
        if (running.has(keyOf(ctx, id))) pending = true;
      }
      return { links, pending, error: lastError };
    }

    function sameRepoRef(downRes, downProject, push, upProject) {
      const d = triggerGraph.splitRepoName(downRes.name);
      const p = triggerGraph.splitRepoName(push.name);
      if (!d.repo || lower(d.repo) !== lower(p.repo)) return false;
      return lower(d.project || downProject) === lower(p.project || upProject);
    }

    function sameSource(res, downProject, upstream, upProject) {
      if (lower(leaf(res.source)) !== lower(upstream.name)) return false;
      const proj = res.project || downProject;
      return lower(proj) === lower(upProject.name) || lower(proj) === lower(upProject.id);
    }

    async function discover(ctx, ups) {
      const prRepoIds = new Set(ups.map((u) => lower(u.prRepoId)));
      const queries = new Set();
      for (const u of ups) {
        queries.add(`"${u.name}" ext:yml`);
        for (const r of u.pushRepos || []) queries.add(`"${triggerGraph.splitRepoName(r.name).repo}" ext:yml`);
      }

      const errors = [];
      const files = new Map();
      await Promise.all(
        [...queries].map(async (q) => {
          try {
            const res = await searchCode(ctx, { searchText: q, $top: 200, $skip: 0, includeFacets: false });
            for (const v of (res && res.results) || []) {
              if (!v.repository || prRepoIds.has(lower(v.repository.id))) continue;
              const key = `${lower(v.repository.id)}|${v.path}`;
              if (!files.has(key)) {
                files.set(key, {
                  project: v.project.name,
                  projectId: v.project.id,
                  repoId: v.repository.id,
                  repo: v.repository.name,
                  path: v.path,
                  branch: (v.versions && v.versions[0] && v.versions[0].branchName) || null,
                });
              }
            }
          } catch (e) {
            errors.push(e && e.message ? e.message : String(e));
          }
        })
      );
      if (errors.length && !files.size) throw new Error(errors[0]);

      // Parse each hit; keep only real links.
      const hits = [];
      await pool([...files.values()], CONCURRENCY, async (f) => {
        const projectBase = `${ctx.orgBase}/${encodeURIComponent(f.project)}`;
        let parsed = null;
        try {
          const text = await client.getRepoText({ projectBase }, f.repoId, f.path, f.branch);
          parsed = text ? triggerGraph.parsePipelineYaml(text, yamlLib) : null;
        } catch (_) {
          parsed = null;
        }
        if (!parsed) return;
        for (const u of ups) {
          for (const rr of parsed.repoResources || []) {
            if (!rr.trigger || !rr.name) continue;
            const push = (u.pushRepos || []).find((p) => sameRepoRef(rr, f.project, p, u.project.name));
            if (push) hits.push({ f, projectBase, u, kind: 'repoCommit', viaRepo: triggerGraph.splitRepoName(rr.name).repo, branches: rr.trigger.branches, stages: [] });
          }
          for (const pr of parsed.pipelineResources || []) {
            if (!sameSource(pr, f.project, u, u.project)) continue;
            hits.push({
              f,
              projectBase,
              u,
              kind: pr.trigger ? 'completion' : 'consumer',
              viaRepo: null,
              branches: pr.trigger ? pr.trigger.branches : null,
              stages: pr.trigger ? pr.trigger.stages : [],
            });
          }
        }
      });

      // Map files to their pipeline definitions (one definitions call per repo).
      const byRepo = new Map();
      for (const h of hits) {
        const k = `${h.projectBase}|${h.f.repoId}`;
        if (!byRepo.has(k)) byRepo.set(k, { projectBase: h.projectBase, repoId: h.f.repoId, defs: null });
      }
      await pool([...byRepo.values()], CONCURRENCY, async (r) => {
        r.defs = await client.listDefinitionsForRepo({ projectBase: r.projectBase }, r.repoId).catch(() => []);
      });

      const linksByUpstream = new Map(ups.map((u) => [u.id, []]));
      const seen = new Set();
      for (const h of hits) {
        const r = byRepo.get(`${h.projectBase}|${h.f.repoId}`);
        const target = triggerGraph.resolveTemplatePath('/', h.f.path);
        for (const d of r.defs || []) {
          const yp = d.process && d.process.yamlFilename;
          if (!yp || triggerGraph.resolveTemplatePath('/', yp) !== target) continue;
          const k = `${h.u.id}|${h.kind}|${d.id}`;
          if (seen.has(k)) continue;
          seen.add(k);
          linksByUpstream.get(h.u.id).push({
            upstream: h.u.id,
            upstreamName: h.u.name,
            kind: h.kind,
            viaRepo: h.viaRepo,
            branches: h.branches,
            stages: h.stages || [],
            downstream: {
              id: d.id,
              name: d.name,
              queueStatus: d.queueStatus || 'enabled',
              project: h.f.project,
              projectBase: h.projectBase,
              repo: h.f.repo,
              repoId: h.f.repoId,
              path: h.f.path,
            },
          });
        }
      }
      return { linksByUpstream, partialErrors: errors };
    }

    /**
     * Refreshes stale upstreams in the background.
     * upstreams: [{ id, name, project: { id, name }, pushRepos: [{ name }], prRepoId }]
     */
    function ensure(ctx, upstreams, { onUpdate, onError } = {}) {
      return (async () => {
        await load(ctx, upstreams.map((u) => u.id));
        const t = clock();
        const todo = upstreams.filter((u) => {
          const k = keyOf(ctx, u.id);
          if (running.has(k)) return false;
          const e = mem.get(k);
          return !e || e.sig !== signature(u) || t - e.at > (e.error ? ERROR_TTL_MS : TTL_MS);
        });
        if (!todo.length) return false;
        for (const u of todo) running.add(keyOf(ctx, u.id));
        try {
          const { linksByUpstream } = await discover(ctx, todo);
          lastError = null;
          for (const u of todo) {
            const entry = { at: clock(), sig: signature(u), links: linksByUpstream.get(u.id) || [] };
            mem.set(keyOf(ctx, u.id), entry);
            if (storage) await storage.set(keyOf(ctx, u.id), entry).catch(() => {});
          }
          if (onUpdate) onUpdate(true);
          return true;
        } catch (e) {
          lastError = e && e.message ? e.message : String(e);
          for (const u of todo) mem.set(keyOf(ctx, u.id), { at: clock(), sig: signature(u), links: [], error: lastError });
          if (onError) onError(e);
          return false;
        } finally {
          for (const u of todo) running.delete(keyOf(ctx, u.id));
        }
      })();
    }

    return { ensure, snapshot, load };
  }

  /** Turns cross-repo links into merge-phase graph nodes (grouped per downstream pipeline). */
  function linksToNodes(links, prRepoId) {
    const byId = new Map();
    for (const l of links) {
      if (lower(l.downstream.repoId) === lower(prRepoId)) continue;
      const d = l.downstream;
      if (!byId.has(d.id)) {
        byId.set(d.id, {
          definitionId: d.id,
          phase: 'merge',
          applies: false,
          reason: null,
          branch: null,
          repoId: d.repoId,
          dependsOn: [],
          consumerOf: [],
          external: { project: d.project, projectBase: d.projectBase, repo: d.repo, path: d.path, name: d.name },
        });
      }
      const n = byId.get(d.id);
      const enabled = (d.queueStatus || 'enabled') === 'enabled';
      if (l.kind === 'consumer') {
        if (!n.consumerOf.includes(l.upstreamName)) n.consumerOf.push(l.upstreamName);
        if (enabled) n.consumerEnabled = true;
        continue;
      }
      n.dependsOn.push({
        definitionId: l.upstream,
        via: [l.kind === 'repoCommit' ? 'repo-commit' : 'yaml'],
        stages: l.stages || [],
        tags: [],
        applies: enabled,
        viaRepo: l.viaRepo,
        branches: l.branches,
      });
      if (enabled) {
        n.applies = true;
        n.reason = null;
      } else if (!n.applies) {
        n.reason = `Pipeline is ${d.queueStatus}`;
      }
    }
    for (const n of byId.values()) {
      if (!n.dependsOn.length && n.consumerOf.length) {
        n.consumer = true;
        n.reason = `Uses artifacts from ${n.consumerOf.join(', ')} (not started automatically)`;
      }
    }
    return [...byId.values()];
  }

  const api = { createCrossRepoService, linksToNodes };
  root.DWMP = root.DWMP || {};
  root.DWMP.crossRepo = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
