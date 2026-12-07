(function (root) {
  'use strict';

  /*
   * Derives "what runs after what" from the YAML pipelines in the PR's repository, with no manual
   * configuration. Two kinds of triggers are modelled:
   *   ci       - `trigger:` (CI). Pipelines whose CI trigger matches the PR's target branch run when the
   *              PR is merged. Classic CI triggers and UI overrides on YAML definitions are honored.
   *   yaml     - `resources.pipelines[*].trigger` (pipeline completion). Evaluated against the branch of
   *              the upstream run, so a `branches: [main]` filter fires after merge but not for PR runs.
   *   classic  - build completion triggers on classic definitions.
   */

  function asArray(v) {
    if (v == null) return [];
    return Array.isArray(v) ? v : [v];
  }

  function strings(v) {
    return asArray(v).filter((x) => x != null && x !== '').map(String);
  }

  const EMPTY_FILTER = Object.freeze({ include: [], exclude: [] });

  function normalizeBranchFilter(b) {
    if (b == null) return { include: [], exclude: [] };
    if (Array.isArray(b) || typeof b === 'string') return { include: strings(b), exclude: [] };
    if (typeof b === 'object') return { include: strings(b.include), exclude: strings(b.exclude) };
    return { include: [], exclude: [] };
  }

  /** Normalizes a pipeline resource `trigger:` value. Returns null when it never triggers. */
  function normalizePipelineTrigger(t) {
    if (t === true || t === 'true') return { branches: { include: [], exclude: [] }, stages: [], tags: [] };
    if (t == null || t === false || t === 'false' || t === 'none') return null;
    if (typeof t === 'object' && !Array.isArray(t)) {
      if (t.enabled === false || t.enabled === 'false') return null;
      return { branches: normalizeBranchFilter(t.branches), stages: strings(t.stages), tags: strings(t.tags) };
    }
    return null;
  }

  /**
   * Normalizes a top-level CI `trigger:`. `present` is false when the key is absent, which in ADO means
   * CI on every branch. Returns null when CI is disabled.
   */
  function normalizeCiTrigger(t, present) {
    const all = { branches: { include: [], exclude: [] }, paths: { include: [], exclude: [] }, batch: false };
    if (!present) return { ...all, implicit: true };
    if (t == null || t === false || t === 'false' || t === 'none') return null;
    if (t === true || t === 'true') return all;
    if (typeof t === 'string' || Array.isArray(t)) return { ...all, branches: { include: strings(t), exclude: [] } };
    if (typeof t === 'object') {
      if (t.enabled === false || t.enabled === 'false') return null;
      return {
        branches: normalizeBranchFilter(t.branches),
        paths: normalizeBranchFilter(t.paths),
        batch: t.batch === true || t.batch === 'true',
      };
    }
    return null;
  }

  /** Extracts triggering pipeline resources from a parsed YAML document. */
  function extractPipelineTriggers(doc) {
    const res = doc && typeof doc === 'object' ? doc.resources : null;
    const pipes = res && typeof res === 'object' ? res.pipelines : null;
    const out = [];
    for (const p of asArray(pipes)) {
      if (!p || typeof p !== 'object' || typeof p.source !== 'string') continue;
      const trigger = normalizePipelineTrigger(p.trigger);
      if (!trigger) continue;
      out.push({
        alias: p.pipeline != null ? String(p.pipeline) : null,
        source: p.source,
        project: p.project != null ? String(p.project) : null,
        trigger,
      });
    }
    return out;
  }

  /**
   * Parses a pipeline YAML file. Returns null when it cannot be parsed, otherwise:
   *   pipelineTriggers   pipeline resources that trigger (completion triggers)
   *   pipelineResources  every pipeline resource, including `trigger: none` (artifact consumers)
   *   ci                 CI trigger (null when `trigger: none`)
   *   repoResources      resources.repositories (with their own triggers)
   *   templateRefs       `template:` references ({ path, repo })
   *   pushCheckouts      repo aliases checked out with persistCredentials (the job can push to them)
   */
  function parsePipelineYaml(text, yamlLib) {
    if (typeof text !== 'string') return null;
    let doc;
    try {
      doc = yamlLib.load(text, { json: true });
    } catch (_) {
      return null;
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
    return {
      pipelineTriggers: extractPipelineTriggers(doc),
      pipelineResources: extractPipelineResources(doc),
      ci: normalizeCiTrigger(doc.trigger, Object.prototype.hasOwnProperty.call(doc, 'trigger')),
      repoResources: extractRepoResources(doc),
      templateRefs: extractTemplateRefs(doc),
      pushCheckouts: extractPushCheckouts(doc),
    };
  }

  function walk(node, visit, depth) {
    const d = depth || 0;
    if (node == null || d > 80) return;
    if (Array.isArray(node)) {
      for (const n of node) walk(n, visit, d + 1);
    } else if (typeof node === 'object') {
      visit(node);
      for (const v of Object.values(node)) walk(v, visit, d + 1);
    }
  }

  /** Every pipeline resource, keeping trigger as null when it doesn't trigger (consumers of its artifacts). */
  function extractPipelineResources(doc) {
    const res = doc && typeof doc === 'object' ? doc.resources : null;
    const pipes = res && typeof res === 'object' ? res.pipelines : null;
    const out = [];
    for (const p of asArray(pipes)) {
      if (!p || typeof p !== 'object' || typeof p.source !== 'string') continue;
      out.push({
        alias: p.pipeline != null ? String(p.pipeline) : null,
        source: p.source,
        project: p.project != null ? String(p.project) : null,
        trigger: normalizePipelineTrigger(p.trigger),
      });
    }
    return out;
  }

  /** Repository resource `trigger:`; null when it never triggers. */
  function normalizeRepoTrigger(t) {
    const none = { include: [], exclude: [] };
    if (t == null || t === false || t === 'false' || t === 'none') return null;
    if (t === true || t === 'true') return { branches: { ...none }, paths: { ...none } };
    if (typeof t === 'string' || Array.isArray(t)) return { branches: { include: strings(t), exclude: [] }, paths: { ...none } };
    if (typeof t === 'object') {
      if (t.enabled === false || t.enabled === 'false') return null;
      return { branches: normalizeBranchFilter(t.branches), paths: normalizeBranchFilter(t.paths) };
    }
    return null;
  }

  function extractRepoResources(doc) {
    const res = doc && typeof doc === 'object' ? doc.resources : null;
    const repos = res && typeof res === 'object' ? res.repositories : null;
    return asArray(repos)
      .filter((r) => r && typeof r === 'object' && typeof r.repository === 'string')
      .map((r) => ({
        alias: r.repository,
        name: typeof r.name === 'string' ? r.name : null,
        type: r.type != null ? String(r.type) : 'git',
        ref: r.ref != null ? String(r.ref) : null,
        trigger: normalizeRepoTrigger(r.trigger),
      }));
  }

  function extractTemplateRefs(doc) {
    const refs = new Set();
    walk(doc, (o) => {
      if (typeof o.template === 'string' && !o.template.includes('${{')) refs.add(o.template.trim());
    });
    return [...refs].map((t) => {
      const at = t.lastIndexOf('@');
      return at > 0 ? { path: t.slice(0, at), repo: t.slice(at + 1) } : { path: t, repo: null };
    });
  }

  function extractPushCheckouts(doc) {
    const aliases = new Set();
    walk(doc, (o) => {
      if (typeof o.checkout === 'string' && (o.persistCredentials === true || o.persistCredentials === 'true')) {
        const a = o.checkout.trim();
        if (a && a !== 'self' && a !== 'none' && !a.includes('${{')) aliases.add(a);
      }
    });
    return [...aliases];
  }

  /** Resolves a template path relative to the including file (repo-root paths start with '/'). */
  function resolveTemplatePath(fromPath, ref) {
    const r = String(ref).replace(/\\/g, '/');
    const base = r.startsWith('/') ? [] : String(fromPath || '/').replace(/\\/g, '/').split('/').slice(0, -1);
    const out = [];
    for (const seg of [...base, ...r.split('/')]) {
      if (!seg || seg === '.') continue;
      if (seg === '..') out.pop();
      else out.push(seg);
    }
    return `/${out.join('/')}`;
  }

  /** "Project/Repo" or "Repo" -> { project, repo }. */
  function splitRepoName(name) {
    const parts = String(name || '').split('/').filter(Boolean);
    return parts.length > 1 ? { project: parts[0], repo: parts[parts.length - 1] } : { project: null, repo: parts[0] || '' };
  }

  /** Pipeline resource triggers only; [] when none, null on parse failure. */
  function parseYamlTriggers(text, yamlLib) {
    const parsed = parsePipelineYaml(text, yamlLib);
    return parsed ? parsed.pipelineTriggers : null;
  }

  /** Converts classic filters (["+refs/heads/main", "-refs/heads/x"]) to include/exclude. */
  function classicBranchFilter(filters) {
    const f = { include: [], exclude: [] };
    for (const raw of strings(filters)) {
      if (raw.startsWith('-')) f.exclude.push(raw.slice(1));
      else f.include.push(raw.replace(/^\+/, ''));
    }
    return f;
  }

  function normalizeRef(name) {
    const s = String(name).trim();
    if (s === '*' || /^refs\//i.test(s)) return s;
    return `refs/heads/${s}`;
  }

  function globRegex(pattern, flags) {
    return new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`, flags);
  }

  function globMatches(pattern, value) {
    return pattern === '*' || globRegex(pattern, 'i').test(value);
  }

  /** ADO branch filter semantics: excludes win; no includes means all branches. */
  function branchMatches(filter, branch) {
    if (!filter) return true;
    const ref = normalizeRef(branch || '');
    const include = filter.include.map(normalizeRef);
    const exclude = filter.exclude.map(normalizeRef);
    if (exclude.some((p) => globMatches(p, ref))) return false;
    if (include.length === 0) return true;
    return include.some((p) => globMatches(p, ref));
  }

  function normalizePath(p) {
    let s = String(p).trim().replace(/\\/g, '/');
    if (!s.startsWith('/')) s = `/${s}`;
    return s.length > 1 ? s.replace(/\/+$/, '') : s;
  }

  /** ADO path filters are case-sensitive prefixes relative to the repo root; `*` wildcards allowed. */
  function pathPatternMatches(pattern, file) {
    const p = normalizePath(pattern);
    if (p === '/' || p === '/*') return true;
    if (p.includes('*')) return globRegex(p, '').test(file) || globRegex(`${p}/*`, '').test(file);
    return file === p || file.startsWith(`${p}/`);
  }

  /** True when at least one changed file passes the filter. Unknown file list (null) counts as a match. */
  function pathFilterMatches(filter, files) {
    if (!filter || (!filter.include.length && !filter.exclude.length)) return true;
    if (!Array.isArray(files)) return true;
    return files.some((f) => {
      const file = normalizePath(f);
      if (filter.exclude.some((p) => pathPatternMatches(p, file))) return false;
      return !filter.include.length || filter.include.some((p) => pathPatternMatches(p, file));
    });
  }

  function definitionIndex(definitions) {
    const byName = new Map();
    const byFullPath = new Map();
    for (const d of Object.values(definitions)) {
      const name = String(d.name || '').toLowerCase();
      const folder = !d.path || d.path === '\\' ? '' : String(d.path).replace(/\\+$/, '');
      const full = `${folder}\\${d.name}`.toLowerCase();
      if (!byName.has(name)) byName.set(name, []);
      byName.get(name).push(d.id);
      byFullPath.set(full.startsWith('\\') ? full : `\\${full}`, [d.id]);
    }
    return { byName, byFullPath };
  }

  function sameProject(value, project) {
    if (!value || !project) return true;
    const v = String(value).toLowerCase();
    return v === String(project.name || '').toLowerCase() || v === String(project.id || '').toLowerCase();
  }

  /** Resolves a pipeline resource `source` to definition ids in the current project. */
  function resolveSource(trigger, index, project) {
    const source = trigger.source;
    if (!source || source.includes('${{') || source.includes('$(')) return [];
    if (!sameProject(trigger.project, project)) return [];
    const s = source.trim().replace(/\//g, '\\');
    if (s.includes('\\')) {
      const full = (s.startsWith('\\') ? s : `\\${s}`).toLowerCase();
      return index.byFullPath.get(full) || [];
    }
    return index.byName.get(s.toLowerCase()) || [];
  }

  /**
   * Builds pipeline-completion edges (upstream -> downstream).
   * definitions:  { [id]: { id, name, path, isYaml, external, classicTriggers } }
   * yamlTriggers: { [downstreamDefId]: extractPipelineTriggers(...) result }
   */
  function buildEdges({ definitions = {}, yamlTriggers = {}, project = null }) {
    const index = definitionIndex(definitions);
    const edges = new Map();

    const add = (from, to, via, extra) => {
      if (from === to || from == null || to == null) return;
      const key = `${from}>${to}`;
      if (!edges.has(key)) edges.set(key, { from, to, via: [], branches: null, stages: [], tags: [] });
      const e = edges.get(key);
      if (!e.via.includes(via)) e.via.push(via);
      if (extra) {
        if (extra.branches && !e.branches) e.branches = extra.branches;
        e.stages = [...new Set([...e.stages, ...(extra.stages || [])])];
        e.tags = [...new Set([...e.tags, ...(extra.tags || [])])];
      }
    };

    for (const [toId, triggers] of Object.entries(yamlTriggers)) {
      if (!Array.isArray(triggers)) continue;
      for (const t of triggers) {
        for (const from of resolveSource(t, index, project)) add(from, Number(toId), 'yaml', t.trigger);
      }
    }

    for (const d of Object.values(definitions)) {
      if (d.isYaml || d.external) continue;
      for (const ct of d.classicTriggers || []) {
        add(ct.definitionId, d.id, 'classic', { branches: classicBranchFilter(ct.branchFilters) });
      }
    }

    return [...edges.values()];
  }

  /**
   * Pipelines whose CI trigger matches the PR's target branch: they run when the PR is merged.
   * ciTriggers: { [defId]: normalizeCiTrigger(...) result }
   * Returns merge-phase root nodes; those whose path filter or queue status rule them out have applies=false.
   */
  function ciRoots({ definitions = {}, ciTriggers = {}, targetBranch, changedFiles = null }) {
    const nodes = [];
    if (!targetBranch) return nodes;
    for (const [id, ci] of Object.entries(ciTriggers)) {
      const d = definitions[id];
      if (!ci || !d) continue;
      if (!branchMatches(ci.branches, targetBranch)) continue;
      let applies = true;
      let reason = null;
      if (!pathFilterMatches(ci.paths, changedFiles)) {
        applies = false;
        reason = 'No changed files match the CI path filter';
      } else if (d.queueStatus && d.queueStatus !== 'enabled') {
        applies = false;
        reason = `Pipeline is ${d.queueStatus}`;
      }
      nodes.push({
        definitionId: Number(id),
        phase: 'merge',
        applies,
        reason,
        branch: targetBranch,
        repoId: d.repoId || null,
        dependsOn: [],
        ci: { branches: ci.branches, paths: ci.paths || EMPTY_FILTER, batch: !!ci.batch, implicit: !!ci.implicit },
      });
    }
    return nodes;
  }

  /**
   * Walks pipeline-completion edges downstream from roots and predicts what will be triggered.
   * roots: [{ definitionId, branch, repoId }] - branch is the root run's source branch
   * Returns nodes: [{ definitionId, phase, applies, reason, branch, repoId, dependsOn: [...] }]
   */
  function expand({ roots = [], edges = [], definitions = {}, phase = 'pr' }) {
    const outgoing = new Map();
    for (const e of edges) {
      if (!outgoing.has(e.from)) outgoing.set(e.from, []);
      outgoing.get(e.from).push(e);
    }

    const rootIds = new Set(roots.map((r) => r.definitionId));
    const nodes = new Map();
    const queue = roots.map((r) => ({ definitionId: r.definitionId, branch: r.branch, repoId: r.repoId }));

    while (queue.length) {
      const up = queue.shift();
      for (const e of outgoing.get(up.definitionId) || []) {
        if (rootIds.has(e.to)) continue;
        const d = definitions[e.to] || null;
        let applies = true;
        let reason = null;
        if (e.branches && !branchMatches(e.branches, up.branch)) {
          applies = false;
          reason = `Trigger branch filter does not match ${up.branch}`;
        } else if (d && d.queueStatus && d.queueStatus !== 'enabled') {
          applies = false;
          reason = `Pipeline is ${d.queueStatus}`;
        }

        if (!nodes.has(e.to)) {
          nodes.set(e.to, { definitionId: e.to, phase, applies: false, reason: null, branch: null, repoId: null, dependsOn: [] });
        }
        const node = nodes.get(e.to);
        node.dependsOn.push({ definitionId: up.definitionId, via: e.via.slice(), stages: e.stages, tags: e.tags, applies });

        if (applies && !node.applies) {
          node.applies = true;
          node.reason = null;
          // Same-repo downstream runs follow the triggering branch; otherwise ADO uses its default branch.
          const sameRepo = d && d.repoId && up.repoId && d.repoId === up.repoId;
          node.branch = sameRepo || !d ? up.branch : d.defaultBranch || up.branch;
          node.repoId = d ? d.repoId || up.repoId : up.repoId;
          queue.push({ definitionId: e.to, branch: node.branch, repoId: node.repoId });
        } else if (!node.applies && !node.reason) {
          node.reason = reason;
        }
      }
    }
    return [...nodes.values()];
  }

  /** Upstream run id for a triggered build, from triggeredByBuild or (fallback) triggerInfo. */
  function upstreamBuildId(build) {
    if (!build) return null;
    if (build.triggeredByBuild && build.triggeredByBuild.id != null) return Number(build.triggeredByBuild.id);
    const info = build.triggerInfo || {};
    for (const [k, v] of Object.entries(info)) {
      if (/(^|\.)(triggering)?(build|run)id$/i.test(k) && /^\d+$/.test(String(v))) return Number(v);
    }
    return null;
  }

  const api = {
    normalizePipelineTrigger,
    normalizeCiTrigger,
    normalizeRepoTrigger,
    extractPipelineTriggers,
    extractPipelineResources,
    extractRepoResources,
    extractTemplateRefs,
    extractPushCheckouts,
    resolveTemplatePath,
    splitRepoName,
    parsePipelineYaml,
    parseYamlTriggers,
    classicBranchFilter,
    branchMatches,
    pathFilterMatches,
    resolveSource,
    definitionIndex,
    buildEdges,
    ciRoots,
    expand,
    upstreamBuildId,
  };
  root.DWMP = root.DWMP || {};
  root.DWMP.triggerGraph = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
