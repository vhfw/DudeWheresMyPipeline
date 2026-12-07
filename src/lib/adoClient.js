(function (root) {
  'use strict';

  const BUILD_POLICY_TYPE_ID = '0609b952-1397-4640-95ec-e00a01b2c241';

  // ADO throttles per user identity (all of the user's ADO traffic, not just ours), so on a 429 we pause
  // every request from this client for Retry-After, and slow down when the rate-limit headers say we're
  // close to the limit.
  const MAX_THROTTLE_RETRIES = 3;
  const DEFAULT_RETRY_MS = 30 * 1000;
  const MIN_PAUSE_MS = 1000;
  const MAX_PAUSE_MS = 5 * 60 * 1000;
  const LOW_REMAINING_FRACTION = 0.1;
  const LOW_REMAINING_PAUSE_MS = 60 * 1000;

  class AdoError extends Error {
    constructor(status, url, message) {
      super(message || `Azure DevOps request failed (${status})`);
      this.name = 'AdoError';
      this.status = status;
      this.url = url;
      this.isAuth = status === 401 || status === 403;
      this.isThrottled = status === 429;
    }
  }

  const clampPause = (ms) => Math.min(MAX_PAUSE_MS, Math.max(MIN_PAUSE_MS, ms));

  function header(res, name) {
    try {
      return res && res.headers && typeof res.headers.get === 'function' ? res.headers.get(name) : null;
    } catch (_) {
      return null;
    }
  }

  /** Retry-After as milliseconds (seconds or HTTP-date), or null. */
  function retryAfterMs(res, nowMs) {
    const v = header(res, 'retry-after');
    if (v == null || v === '') return null;
    const secs = Number(v);
    if (Number.isFinite(secs)) return secs * 1000;
    const at = Date.parse(v);
    return Number.isFinite(at) ? Math.max(0, at - nowMs) : null;
  }

  /** Pause suggested by X-RateLimit-* when under LOW_REMAINING_FRACTION of the budget is left, or null. */
  function lowBudgetPauseMs(res, nowMs) {
    const remaining = Number(header(res, 'x-ratelimit-remaining'));
    const limit = Number(header(res, 'x-ratelimit-limit'));
    if (!Number.isFinite(remaining) || !Number.isFinite(limit) || limit <= 0) return null;
    if (remaining > limit * LOW_REMAINING_FRACTION) return null;
    const reset = Number(header(res, 'x-ratelimit-reset'));
    const untilReset = Number.isFinite(reset) ? reset * 1000 - nowMs : LOW_REMAINING_PAUSE_MS;
    return Math.min(LOW_REMAINING_PAUSE_MS, untilReset);
  }

  /** Shared pause gate: while paused, every request waits. onChange(fn) is told the resume time (0 = running). */
  function createThrottle(sleep, now) {
    let until = 0;
    const listeners = new Set();
    const notify = () => {
      const v = until > now() ? until : 0;
      for (const fn of listeners) {
        try {
          fn(v);
        } catch (_) {
          // A broken listener must not break requests.
        }
      }
    };
    return {
      pausedUntil: () => (until > now() ? until : 0),
      pause(ms) {
        const t = now() + clampPause(ms);
        if (t > until) {
          until = t;
          notify();
        }
      },
      async wait() {
        while (until > now()) await sleep(until - now());
        if (until) {
          until = 0;
          notify();
        }
      },
      onChange(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };
  }

  function chunk(arr, size) {
    const out = [];
    for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
    return out;
  }

  /**
   * Thin ADO REST client. Uses the signed-in browser session (same-origin cookies).
   * options: { sleep(ms), now() } for tests.
   */
  function createClient(fetchImpl, options) {
    const rawFetch = fetchImpl || ((...args) => root.fetch(...args));
    const sleep = (options && options.sleep) || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    const now = (options && options.now) || (() => Date.now());
    const throttle = createThrottle(sleep, now);
    const q = encodeURIComponent;

    // Every request goes through the throttle gate; 429s pause everything and are retried.
    async function doFetch(url, init) {
      for (let attempt = 0; ; attempt++) {
        await throttle.wait();
        const res = await rawFetch(url, init);
        const retryMs = retryAfterMs(res, now());
        if (res.status === 429 || (res.status === 503 && retryMs != null)) {
          throttle.pause(retryMs == null ? DEFAULT_RETRY_MS : retryMs);
          if (attempt < MAX_THROTTLE_RETRIES) continue;
          return res;
        }
        // ADO also sends Retry-After on successful-but-delayed responses as an early warning.
        const softMs = retryMs != null && retryMs > 0 ? retryMs : lowBudgetPauseMs(res, now());
        if (softMs != null && softMs > 0) throttle.pause(softMs);
        return res;
      }
    }

    async function request(url, opts) {
      const allow404 = !!(opts && opts.allow404);
      const res = await doFetch(url, {
        credentials: 'include',
        headers: { Accept: 'application/json', 'X-TFS-FedAuthRedirect': 'Suppress' },
      });
      if (allow404 && res.status === 404) return { data: null, headers: res.headers };
      if (!res.ok) {
        throw new AdoError(
          res.status,
          url,
          res.status === 401 || res.status === 403
            ? 'Not authorized. Are you signed in to Azure DevOps?'
            : res.status === 429
              ? 'Azure DevOps is rate-limiting requests (HTTP 429)'
              : undefined
        );
      }
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (!ct.includes('json')) throw new AdoError(401, url, 'Unexpected non-JSON response. Are you signed in?');
      return { data: await res.json(), headers: res.headers };
    }

    async function getJson(url, opts) {
      return (await request(url, opts)).data;
    }

    // Code Search lives on almsearch.dev.azure.com, which won't accept the page's cookies (CORS
    // Allow-Origin: *). ADO's web UI instead gets a short-lived session token from its own origin and sends
    // it as a bearer token; we do the same. Cached per org until shortly before it expires.
    const sessionTokens = new Map();
    async function sessionToken(ctx) {
      const cached = sessionTokens.get(ctx.orgBase);
      if (cached && cached.expires - Date.now() > 2 * 60 * 1000) return cached.token;
      const res = await doFetch(`${ctx.orgBase}/_apis/WebPlatformAuth/SessionToken?api-version=7.1-preview.1`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-TFS-FedAuthRedirect': 'Suppress' },
        body: JSON.stringify({ appId: '00000000-0000-0000-0000-000000000000', force: false, tokenType: 0 }),
      });
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (!res.ok || !ct.includes('json')) throw new AdoError(res.status, 'SessionToken', `Could not get a search token (HTTP ${res.status})`);
      const data = await res.json();
      if (!data || !data.token) throw new AdoError(res.status, 'SessionToken', 'Could not get a search token');
      sessionTokens.set(ctx.orgBase, { token: data.token, expires: Date.parse(data.validTo) || Date.now() + 10 * 60 * 1000 });
      return data.token;
    }

    return {
      /** Rate-limit state: pausedUntil() -> epoch ms or 0; onChange(fn(untilMs)) -> unsubscribe. */
      throttle: { pausedUntil: throttle.pausedUntil, onChange: throttle.onChange },

      /** Org-wide Code Search (POST body as documented for codesearchresults). */
      async codeSearch(ctx, body) {
        const url = `https://almsearch.dev.azure.com/${encodeURIComponent(ctx.org)}/_apis/search/codesearchresults?api-version=7.1`;
        const send = async (token) =>
          doFetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify(body),
          });
        let res = await send(await sessionToken(ctx));
        if (res.status === 401) {
          sessionTokens.delete(ctx.orgBase);
          res = await send(await sessionToken(ctx));
        }
        if (!res.ok) throw new AdoError(res.status, url, `Code Search failed (HTTP ${res.status})`);
        return res.json();
      },

      getPullRequest(ctx) {
        return getJson(`${ctx.projectBase}/_apis/git/repositories/${ctx.repo}/pullrequests/${ctx.prId}?api-version=7.1`);
      },

      async getBuildPolicyEvaluations(ctx, projectId) {
        const artifactId = `vstfs:///CodeReview/CodeReviewId/${projectId}/${ctx.prId}`;
        const data = await getJson(
          `${ctx.projectBase}/_apis/policy/evaluations?artifactId=${q(artifactId)}&api-version=7.1-preview.1`
        );
        return ((data && data.value) || []).filter(
          (p) => p && p.configuration && p.configuration.type && p.configuration.type.id === BUILD_POLICY_TYPE_ID
        );
      },

      async getBuildsForBranch(ctx, branchName) {
        const data = await getJson(
          `${ctx.projectBase}/_apis/build/builds?branchName=${q(branchName)}&queryOrder=queueTimeDescending&$top=200&api-version=7.1`
        );
        return (data && data.value) || [];
      },

      async getBuildsByIds(ctx, ids) {
        const results = [];
        for (const group of chunk(ids, 50)) {
          const data = await getJson(`${ctx.projectBase}/_apis/build/builds?buildIds=${group.join(',')}&api-version=7.1`);
          results.push(...((data && data.value) || []));
        }
        return results;
      },

      /**
       * Recent runs of specific pipelines (queued at or after minTimeIso). Scoped by definition id, so it
       * stays fast in very large projects (a project-wide branchName query took ~45 s in msazure/One).
       */
      async getBuildsForDefinitions(ctx, ids, minTimeIso, top) {
        const results = [];
        await Promise.all(
          chunk([...new Set(ids)], 50).map(async (group) => {
            const data = await getJson(
              `${ctx.projectBase}/_apis/build/builds?definitions=${group.join(',')}&minTime=${q(minTimeIso)}` +
                `&queryOrder=queueTimeDescending&$top=${top || 500}&api-version=7.1`
            );
            results.push(...((data && data.value) || []));
          })
        );
        return results;
      },

      /** Ids of the pipelines whose source lives in the repo (no trigger details; fast). */
      async listDefinitionIdsForRepo(ctx, repoId) {
        const data = await getJson(
          `${ctx.projectBase}/_apis/build/definitions?repositoryId=${q(repoId)}&repositoryType=TfsGit&$top=1000&api-version=7.1`
        );
        return ((data && data.value) || []).map((d) => ({ id: d.id, name: d.name, path: d.path }));
      },

      /** Paths changed by the PR (latest iteration vs. target). */
      async getPullRequestChangedFiles(ctx, repoId, prId) {
        const its = await getJson(
          `${ctx.projectBase}/_apis/git/repositories/${repoId}/pullRequests/${prId}/iterations?api-version=7.1`
        );
        const list = (its && its.value) || [];
        if (!list.length) return [];
        const last = Math.max(...list.map((i) => i.id));
        const files = new Set();
        let skip = 0;
        for (let page = 0; page < 20; page++) {
          const data = await getJson(
            `${ctx.projectBase}/_apis/git/repositories/${repoId}/pullRequests/${prId}/iterations/${last}/changes` +
              `?$top=2000&$skip=${skip}&$compareTo=0&api-version=7.1`
          );
          for (const c of (data && data.changeEntries) || []) {
            if (c.item && c.item.path) files.add(c.item.path);
            if (c.originalPath) files.add(c.originalPath);
          }
          if (!data || !data.nextSkip) break;
          skip = data.nextSkip;
        }
        return [...files];
      },

      async getDefinitions(ctx, ids) {
        const map = {};
        for (const group of chunk(ids, 50)) {
          const data = await getJson(
            `${ctx.projectBase}/_apis/build/definitions?definitionIds=${group.join(',')}&api-version=7.1`
          );
          for (const d of (data && data.value) || []) map[d.id] = { id: d.id, name: d.name, path: d.path };
        }
        return map;
      },

      /**
       * Definitions whose YAML/source lives in the given repo, with process and trigger details.
       * Paging is best-effort: ADO has rejected continuation tokens for this query (HTTP 400) in large
       * projects, so later pages are attempted but a failure keeps what was already read.
       */
      async listDefinitionsForRepo(ctx, repoId) {
        const base =
          `${ctx.projectBase}/_apis/build/definitions?repositoryId=${q(repoId)}&repositoryType=TfsGit` +
          `&includeAllProperties=true&$top=1000&api-version=7.1`;
        const first = await request(base);
        const all = ((first.data && first.data.value) || []).slice();
        let token = first.headers.get('x-ms-continuationtoken');
        for (let page = 0; token && page < 20; page++) {
          try {
            const next = await request(`${base}&continuationToken=${q(token)}`);
            all.push(...((next.data && next.data.value) || []));
            token = next.headers.get('x-ms-continuationtoken');
          } catch (_) {
            break;
          }
        }
        return all;
      },

      async getTimeline(ctx, buildId) {
        const data = await getJson(`${ctx.projectBase}/_apis/build/builds/${buildId}/timeline?api-version=7.1`, {
          allow404: true,
        });
        return (data && data.records) || [];
      },

      /** Commit id at the tip of a branch, or null. */
      async getBranchHead(ctx, repoId, branchRef) {
        const short = (branchRef || '').replace(/^refs\//, '');
        const data = await getJson(
          `${ctx.projectBase}/_apis/git/repositories/${repoId}/refs?filter=${q(short)}&api-version=7.1`,
          { allow404: true }
        );
        const ref = ((data && data.value) || []).find((r) => r.name === branchRef);
        return ref ? ref.objectId : null;
      },

      /** Text content of a repo file at a branch; null if missing. */
      async getRepoText(ctx, repoId, path, branchRef) {
        const branch = (branchRef || '').replace(/^refs\/heads\//, '');
        const p = path.startsWith('/') ? path : `/${path}`;
        let url = `${ctx.projectBase}/_apis/git/repositories/${repoId}/items?path=${q(p)}&includeContent=true&api-version=7.1`;
        if (branch) url += `&versionDescriptor.version=${q(branch)}&versionDescriptor.versionType=branch`;
        const item = await getJson(url, { allow404: true });
        return item && typeof item.content === 'string' ? item.content : null;
      },
    };
  }

  const api = { createClient, AdoError, BUILD_POLICY_TYPE_ID };
  root.DWMP = root.DWMP || {};
  root.DWMP.adoClient = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
