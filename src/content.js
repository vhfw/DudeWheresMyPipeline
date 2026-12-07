(function () {
  'use strict';

  const D = globalThis.DWMP;
  const DEFAULTS = Object.freeze({
    pollSeconds: 20,
    idlePollSeconds: 60,
    showStages: true,
    discoverDownstream: true,
    crossRepo: true,
    placement: 'auto',
  });

  const chromeStorage = (globalThis.chrome && chrome.storage) || null;
  const client = D.adoClient.createClient((...args) => fetch(...args));
  // One long-lived collector so its caches (stage timelines, project ids) survive PR-to-PR navigation.
  const collector = D.collector.createCollector(client, D.statusModel, D.triggerGraph, D.crossRepo);
  const localStore = chromeStorage && chromeStorage.local
    ? {
        get: (key) => new Promise((resolve) => chromeStorage.local.get(key, (v) => resolve(v ? v[key] : undefined))),
        set: (key, value) => new Promise((resolve) => chromeStorage.local.set({ [key]: value }, () => resolve())),
      }
    : null;
  const graphService = D.graphService.createGraphService({
    client,
    triggerGraph: D.triggerGraph,
    yamlLib: globalThis.jsyaml,
    storage: localStore,
  });

  const crossRepoService = D.crossRepo.createCrossRepoService({
    client,
    searchCode: (ctx, body) => client.codeSearch(ctx, body),
    triggerGraph: D.triggerGraph,
    yamlLib: globalThis.jsyaml,
    storage: localStore,
  });

  let settings = { ...DEFAULTS };
  let current = null; // { ctx, collector, timer, generation, inFlight }
  let generation = 0;
  let panel = null;

  function getStored(area, defaults) {
    return new Promise((resolve) => {
      if (!chromeStorage || !chromeStorage[area]) return resolve({ ...defaults });
      chromeStorage[area].get(defaults, (v) => resolve(v || { ...defaults }));
    });
  }

  async function loadSettings() {
    const s = await getStored('sync', DEFAULTS);
    settings = {
      pollSeconds: Math.max(5, Number(s.pollSeconds) || DEFAULTS.pollSeconds),
      idlePollSeconds: Math.max(10, Number(s.idlePollSeconds) || DEFAULTS.idlePollSeconds),
      showStages: s.showStages !== false,
      discoverDownstream: s.discoverDownstream !== false,
      crossRepo: s.crossRepo !== false,
      placement: s.placement === 'floating' ? 'floating' : 'auto',
    };
    if (panel) panel.setPlacement(settings.placement);
  }

  // Last model + request hints per PR, in extension storage so any tab (or a reload) paints instantly and
  // can fire all requests in parallel. Kept to the most recent MAX_REMEMBERED PRs.
  const MAX_REMEMBERED = 30;
  const REMEMBER_KEY = 'dwmp:recentPrs';
  function readRemembered(ctx) {
    return new Promise((resolve) => {
      if (!chromeStorage || !chromeStorage.local) return resolve(null);
      chromeStorage.local.get(REMEMBER_KEY, (v) => {
        const all = (v && v[REMEMBER_KEY]) || {};
        resolve(all[ctx.key] || null);
      });
    });
  }
  function remember(ctx, model) {
    if (!chromeStorage || !chromeStorage.local) return;
    chromeStorage.local.get(REMEMBER_KEY, (v) => {
      const all = (v && v[REMEMBER_KEY]) || {};
      all[ctx.key] = { at: Date.now(), model, hints: model.hints || null };
      const keys = Object.keys(all).sort((a, b) => all[b].at - all[a].at);
      for (const k of keys.slice(MAX_REMEMBERED)) delete all[k];
      chromeStorage.local.set({ [REMEMBER_KEY]: all });
    });
  }

  function stop() {
    if (current && current.timer) clearTimeout(current.timer);
    current = null;
  }

  function schedule(model) {
    if (!current) return;
    clearTimeout(current.timer);
    const busy = !model || model.summary.anyActive;
    const secs = busy ? settings.pollSeconds : settings.idlePollSeconds;
    current.timer = setTimeout(refresh, secs * 1000);
  }

  function graphApiFor(ctx, myGen) {
    const mine = () => current && current.generation === myGen;
    return {
      prepare: (repoId) => graphService.loadCached(ctx, repoId),
      ensure: (repoId) =>
        graphService.ensure(ctx, repoId, {
          onProgress: (p) => mine() && panel.setProgress(p),
          onUpdate: (changed) => {
            if (!mine()) return;
            panel.setProgress(null);
            if (changed) refresh();
          },
          onError: (e) => mine() && panel.setProgress({ error: e.message }),
        }),
      snapshot: (repoId, project, extra) => graphService.snapshot(ctx, repoId, project, extra),
      xrepo: {
        load: (ids) => crossRepoService.load(ctx, ids),
        ensure: (ups) =>
          crossRepoService.ensure(ctx, ups, {
            onUpdate: (changed) => mine() && changed && refresh(),
            onError: () => mine() && refresh(),
          }),
        snapshot: (ids) => crossRepoService.snapshot(ctx, ids),
      },
    };
  }

  async function refresh() {
    if (!current) return;
    const { ctx, generation: myGen } = current;
    if (document.hidden) {
      schedule(null);
      return;
    }
    if (current.inFlight) {
      current.again = true;
      return;
    }
    current.inFlight = true;
    current.again = false;
    panel.showLoading();
    let model = null;
    const mine = () => current && current.generation === myGen;
    try {
      model = await current.collector.collect(
        ctx,
        settings,
        graphApiFor(ctx, myGen),
        (partial) => {
          if (mine()) panel.render(partial);
        },
        current.hints
      );
      if (!mine()) return;
      panel.render(model);
      current.hints = model.hints || current.hints;
      remember(ctx, model);
    } catch (err) {
      if (!mine()) return;
      panel.renderError(err);
    } finally {
      if (mine()) current.inFlight = false;
    }
    if (mine() && current.again) {
      refresh();
      return;
    }
    schedule(model);
  }

  async function onLocationChange() {
    const ctx = D.prContext.parse(location.href);
    if (current && ctx && current.ctx.key === ctx.key) {
      // Same PR, different tab (Overview / Files / ...).
      panel.relocate();
      return;
    }
    stop();
    if (!ctx) {
      if (panel) panel.unmount();
      return;
    }
    if (!panel) {
      const local = await getStored('local', { collapsed: false });
      panel = D.panel.create({
        collapsed: local.collapsed,
        placement: settings.placement,
        onRefresh: () => refresh(),
        onToggle: (collapsed) => chromeStorage && chromeStorage.local && chromeStorage.local.set({ collapsed }),
      });
      client.throttle.onChange((until) => panel && panel.setThrottle(until));
      panel.setThrottle(client.throttle.pausedUntil());
    }
    panel.reset();
    panel.activate();
    current = {
      ctx,
      collector,
      timer: null,
      generation: ++generation,
      inFlight: false,
      hints: null,
    };
    const myGen = current.generation;
    const remembered = await readRemembered(ctx);
    if (!current || current.generation !== myGen) return;
    if (remembered) {
      current.hints = remembered.hints;
      if (remembered.model) panel.render(remembered.model, { cached: true });
    }
    refresh();
  }

  async function init() {
    await loadSettings();
    if (chromeStorage && chromeStorage.onChanged) {
      chromeStorage.onChanged.addListener((changes, area) => {
        if (area === 'sync') loadSettings().then(() => current && refresh());
      });
    }
    let lastHref = location.href;
    setInterval(() => {
      if (location.href !== lastHref) {
        lastHref = location.href;
        onLocationChange();
      }
    }, 500);
    window.addEventListener('popstate', onLocationChange);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && current) refresh();
    });
    onLocationChange();
  }

  init();
})();
