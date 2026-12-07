(function (root) {
  'use strict';

  /*
   * Renders the pipeline list as a card at the top of the PR Overview tab, styled to match Azure DevOps.
   * Colors come from ADO's theme CSS variables (which inherit into the shadow root), so light/dark themes
   * follow the page. If the Overview layout can't be found, it falls back to a floating card.
   */

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const C = {
    success: 'var(--status-success-foreground, #107c10)',
    failed: 'var(--status-error-foreground, #cd4a45)',
    running: 'var(--communication-foreground, #0078d4)',
    warning: 'var(--status-warning-foreground, #d67f3c)',
    neutral: 'var(--text-secondary-color, #8a8886)',
  };

  // [shape, color, glyph]
  const STATUS_ICONS = {
    succeeded: ['fill', C.success, 'M6.6 10.4 4.3 8.1l-.8.8 3.1 3.1 5.9-5.9-.8-.8z'],
    partiallySucceeded: ['fill', C.warning, 'M7.3 3.8h1.4v5.4H7.3zM7.3 10.6h1.4V12H7.3z'],
    failed: ['fill', C.failed, 'M5.3 4.6 8 7.3l2.7-2.7.7.7L8.7 8l2.7 2.7-.7.7L8 8.7l-2.7 2.7-.7-.7L7.3 8 4.6 5.3z'],
    canceled: ['fill', C.neutral, 'M4.5 7.3h7v1.4h-7z'],
    expired: ['fill', C.warning, 'M8 4a4 4 0 1 0 4 4h-1.3A2.7 2.7 0 1 1 8 5.3V7l2.3-2.3L8 2.4z'],
    running: ['spin', C.running, null],
    queued: ['ring', C.running, 'M7.4 4.5h1.2v3.2l2.2 1.3-.6 1-2.8-1.6z'],
    notRun: ['dash', C.neutral, null],
    skipped: ['ring', C.neutral, 'M4.5 7.4h5.2L7.9 5.6l.8-.8L12 8l-3.3 3.2-.8-.8 1.8-1.8H4.5z'],
    notApplicable: ['ring', C.neutral, 'M4.5 7.4h7v1.2h-7z'],
    unknown: ['ring', C.neutral, null],
  };

  function svgEl(tag, attrs) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    return el;
  }

  function statusIcon(state, size, title) {
    const [shape, color, glyph] = STATUS_ICONS[state] || STATUS_ICONS.unknown;
    const svg = svgEl('svg', { viewBox: '0 0 16 16', width: String(size), height: String(size), class: `ico ico-${shape}`, role: 'img' });
    svg.style.color = color;
    if (title) svg.append(Object.assign(svgEl('title', {}), { textContent: title }));
    if (shape === 'fill') {
      svg.append(svgEl('circle', { cx: '8', cy: '8', r: '8', fill: 'currentColor' }));
      if (glyph) svg.append(svgEl('path', { d: glyph, fill: '#fff' }));
    } else if (shape === 'spin') {
      svg.append(svgEl('circle', { cx: '8', cy: '8', r: '6.5', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', opacity: '.25' }));
      svg.append(svgEl('path', { d: 'M8 1.5A6.5 6.5 0 0 1 14.5 8', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', class: 'arc' }));
    } else {
      const dash = shape === 'dash' ? { 'stroke-dasharray': '2.6 1.8' } : {};
      svg.append(svgEl('circle', { cx: '8', cy: '8', r: '7', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.3', ...dash }));
      if (glyph) svg.append(svgEl('path', { d: glyph, fill: 'currentColor' }));
    }
    return svg;
  }

  const VIA_LABELS = {
    yaml: 'pipeline completion trigger',
    classic: 'build completion trigger',
    observed: 'run observed',
    'repo-commit': 'repo trigger',
  };

  const CSS = `
    :host { display: block; }
    .card {
      font-family: inherit; font-size: 14px; line-height: 20px;
      color: var(--text-primary-color, rgba(0,0,0,.9));
      background: var(--callout-background-color, var(--background-color, #fff));
      border-radius: 4px; margin-bottom: 16px;
      box-shadow: 0 1.6px 3.6px 0 rgba(0,0,0,.132), 0 .3px .9px 0 rgba(0,0,0,.108);
    }
    .card.floating { position: fixed; right: 16px; bottom: 16px; width: 440px; max-height: 65vh; z-index: 2147483000;
      display: flex; flex-direction: column; margin: 0; box-shadow: 0 6.4px 14.4px 0 rgba(0,0,0,.132), 0 1.2px 3.6px 0 rgba(0,0,0,.108); }
    .hdr { display: flex; align-items: center; gap: 8px; padding: 16px 20px 8px; }
    .collapsed .hdr { padding-bottom: 16px; }
    .title { font-size: 17px; font-weight: 600; line-height: 24px; }
    .summary { color: var(--text-secondary-color, rgba(0,0,0,.55)); font-size: 13px; flex: 1; }
    .btn { border: none; background: transparent; cursor: pointer; color: var(--text-secondary-color, rgba(0,0,0,.55));
      width: 32px; height: 32px; border-radius: 2px; font: inherit; font-size: 16px; line-height: 32px; padding: 0; }
    .btn:hover { background: var(--component-grid-row-hover-color, rgba(0,0,0,.04)); color: var(--text-primary-color, rgba(0,0,0,.9)); }
    .body { padding: 0 8px 8px; overflow-y: auto; }
    .collapsed .body, .collapsed .ftr { display: none; }
    .row { display: grid; grid-template-columns: 20px 1fr auto; gap: 0 12px; align-items: start; padding: 8px 12px; border-radius: 2px; }
    .row:hover { background: var(--component-grid-row-hover-color, rgba(0,0,0,.04)); }
    .row .ico { margin-top: 2px; }
    .name { color: var(--text-primary-color, rgba(0,0,0,.9)); text-decoration: none; font-weight: 600; word-break: break-word; }
    a.name:hover { color: var(--communication-foreground, #0078d4); text-decoration: underline; }
    .sub { color: var(--text-secondary-color, rgba(0,0,0,.55)); font-size: 12px; line-height: 16px; margin-top: 2px; }
    .sub a { color: inherit; }
    .sub a:hover { color: var(--communication-foreground, #0078d4); }
    .note { font-size: 12px; line-height: 16px; margin-top: 2px; color: var(--text-secondary-color, rgba(0,0,0,.55)); }
    .note.bad { color: var(--status-error-foreground, #cd4a45); }
    .right { color: var(--text-secondary-color, rgba(0,0,0,.55)); font-size: 12px; white-space: nowrap; text-align: right; }
    .pill { display: inline-block; font-size: 11px; line-height: 16px; padding: 0 6px; margin-left: 6px; border-radius: 8px; font-weight: 600;
      vertical-align: 1px; background: var(--component-label-default-color, rgba(0,0,0,.06)); color: var(--text-secondary-color, rgba(0,0,0,.55)); }
    .pill.next { background: rgba(16,124,16,.12); color: var(--status-success-foreground, #107c10); }
    .pill.req { background: rgba(0,120,212,.1); color: var(--communication-foreground, #0078d4); }
    .pill.merge { background: rgba(135,100,184,.14); color: #8764b8; }
    .consumers { margin: 4px 0 0; padding: 8px 12px; border-radius: 2px; }
    .consumers summary { display: grid; grid-template-columns: 20px 1fr; gap: 0 12px; cursor: pointer; list-style: none; }
    .consumers summary::-webkit-details-marker { display: none; }
    .consumers summary .ico { margin-top: 2px; grid-row: span 2; }
    .consumers summary .name { color: var(--text-primary-color, rgba(0,0,0,.9)); }
    .consumers summary .sub { grid-column: 2; }
    .consumers ul { margin: 6px 0 0 32px; padding: 0; columns: 2; font-size: 12px; line-height: 18px; }
    .consumers li { break-inside: avoid; }
    .consumers a { color: var(--text-secondary-color, rgba(0,0,0,.55)); }
    .consumers a:hover { color: var(--communication-foreground, #0078d4); }
    .stages { display: flex; flex-wrap: wrap; gap: 2px 10px; margin-top: 4px; font-size: 12px; line-height: 16px;
      color: var(--text-secondary-color, rgba(0,0,0,.55)); }
    .stage { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; }
    .off { text-decoration: line-through; }
    .ftr { padding: 0 20px 12px; font-size: 12px; color: var(--text-disabled-color, rgba(0,0,0,.38)); }
    .empty, .err { padding: 8px 12px 12px; font-size: 13px; color: var(--text-secondary-color, rgba(0,0,0,.55)); }
    .err { color: var(--status-error-foreground, #cd4a45); }
    .ico-spin .arc { transform-origin: 8px 8px; animation: dwmp-spin 1s linear infinite; }
    @keyframes dwmp-spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .ico-spin .arc { animation-duration: 3s; } }
  `;

  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v);
    }
    for (const c of children.flat(Infinity)) {
      if (c == null || c === false) continue;
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }

  function fmtDuration(ms) {
    if (!(ms >= 0)) return '';
    const s = Math.round(ms / 1000);
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ${s % 60}s`;
    return `${Math.floor(m / 60)}h ${m % 60}m`;
  }

  function rightText(e, now) {
    const b = e.build;
    if (!b) return '';
    const start = b.startTime ? Date.parse(b.startTime) : null;
    const finish = b.finishTime ? Date.parse(b.finishTime) : null;
    const queued = b.queueTime ? Date.parse(b.queueTime) : null;
    if (e.state === 'running' && start) return fmtDuration(now - start);
    if (e.state === 'queued' && queued) return `queued ${fmtDuration(now - queued)}`;
    if (start && finish) return fmtDuration(finish - start);
    return '';
  }

  function link(href, cls, text, title) {
    const safe = typeof href === 'string' && /^https:\/\//i.test(href) ? href : null;
    return h(safe ? 'a' : 'span', { class: cls, href: safe, target: '_blank', rel: 'noopener noreferrer', title, text });
  }

  function triggerText(e, pr) {
    if (e.ci) {
      const target = (pr && pr.targetBranch) || 'the target branch';
      const extra = [];
      if (e.ci.implicit) extra.push('no trigger in YAML = all branches');
      if (e.ci.paths && e.ci.paths.include.length) extra.push(`paths ${e.ci.paths.include.join(', ')}`);
      if (e.ci.paths && e.ci.paths.exclude.length) extra.push(`excluding ${e.ci.paths.exclude.join(', ')}`);
      if (e.ci.batch) extra.push('batched');
      return [`Runs on merge to ${target}${extra.length ? ` (${extra.join('; ')})` : ''}`];
    }
    if (!e.triggers || !e.triggers.length) return [];
    const parts = ['Triggered by '];
    e.triggers.forEach((t, i) => {
      if (i > 0) parts.push(' or ');
      const repoCommit = (t.via || []).includes('repo-commit');
      const branches = t.branches && t.branches.include && t.branches.include.length ? t.branches.include.join(', ') : null;
      const how = [
        repoCommit
          ? `commits to ${t.viaRepo || 'a watched repo'}${branches ? ` (${branches})` : ''}`
          : (t.via || []).map((v) => VIA_LABELS[v] || v).join(', '),
        t.stages && t.stages.length ? `after stage ${t.stages.join(', ')}` : null,
        t.tags && t.tags.length ? `requires tag ${t.tags.join(', ')}` : null,
      ].filter(Boolean);
      parts.push(h('span', { class: t.applies === false ? 'off' : null, text: t.name }));
      if (how.length) parts.push(repoCommit ? ` ${how.join('; ')}` : ` (${how.join('; ')})`);
    });
    return parts;
  }

  function stateText(e) {
    if (e.consumer) return 'Not started automatically';
    if (e.state === 'notRun' && e.manual) return 'Not yet run · manual queue required';
    if (e.state === 'expired' && e.lastResult) return `Expired (last run ${e.lastResult}) · re-queue needed`;
    if (e.state === 'notApplicable') return e.phase === 'merge' ? 'Will not run after merge' : 'Will not run for this PR';
    return e.stateLabel;
  }

  function renderEntry(e, now, pr) {
    const LABELS = root.DWMP.statusModel.LABELS;
    const subParts = [stateText(e)];
    if (e.build) subParts.push(' · ', link(e.build.url, null, `#${e.build.number}`, 'Open run'));
    subParts.push(' · ', link(e.definitionUrl, null, 'pipeline', 'Open pipeline'));
    if (e.external && e.external.repo) subParts.push(` · in ${e.external.repo}`);

    let note = null;
    if (e.reason) note = h('div', { class: 'note', text: e.reason });
    else if (e.blockedBy && e.blockedBy.length) note = h('div', { class: 'note bad', text: `Blocked: ${e.blockedBy.join(', ')} did not succeed` });
    else if (e.waitingOn && e.waitingOn.length) {
      const mergeOnly = e.waitingOn.length === 1 && e.waitingOn[0] === root.DWMP.statusModel.MERGE_PENDING;
      if (!mergeOnly) note = h('div', { class: 'note', text: `Waiting on ${e.waitingOn.join(' or ')}` });
    }

    const trig = triggerText(e, pr);
    const stages = e.stages.length
      ? h(
          'div',
          { class: 'stages' },
          e.stages.map((s) => h('span', { class: 'stage', title: `${s.name}: ${LABELS[s.state]}` }, statusIcon(s.state, 12), s.name))
        )
      : null;

    return h(
      'div',
      { class: 'row' },
      statusIcon(e.state, 16, e.stateLabel),
      h(
        'div',
        null,
        h(
          'div',
          null,
          link(e.url, 'name', e.name, e.buildUrl ? 'Open this run' : 'Open pipeline (no run yet)'),
          e.required && e.phase !== 'merge' ? h('span', { class: 'pill req', text: 'Required' }) : null,
          e.phase === 'merge' && !e.consumer && e.state !== 'notApplicable'
            ? h('span', { class: 'pill merge', title: 'Runs after the PR is merged', text: 'Runs after merge' })
            : null,
          e.consumer ? h('span', { class: 'pill', title: 'Uses this PR\u2019s post-merge artifacts', text: 'Uses artifacts' }) : null,
          e.upNext ? h('span', { class: 'pill next', text: 'Up next' }) : null,
          e.stale ? h('span', { class: 'pill', title: 'Ran against an older PR merge commit', text: 'Stale' }) : null,
          e.previousBuild ? h('span', { class: 'pill', title: `Previous run #${e.previousBuild.number} was for an earlier upstream run`, text: 'Re-run pending' }) : null
        ),
        h('div', { class: 'sub' }, subParts),
        trig.length ? h('div', { class: 'sub' }, trig) : null,
        note,
        stages
      ),
      h('div', { class: 'right', text: rightText(e, now) })
    );
  }

  /** Pipelines that use the post-merge artifacts but aren't started by them: one collapsible row. */
  function renderConsumers(consumers) {
    const sources = [...new Set(consumers.flatMap((e) => (e.reason || '').replace(/^Uses artifacts from /, '').replace(/ \(not started automatically\)$/, '').split(', ')))].filter(Boolean);
    const repos = [...new Set(consumers.map((e) => e.external && e.external.repo).filter(Boolean))];
    return h(
      'details',
      { class: 'consumers' },
      h(
        'summary',
        null,
        statusIcon('notApplicable', 16),
        h('span', { class: 'name', text: `${consumers.length} pipeline${consumers.length === 1 ? '' : 's'} use these artifacts` }),
        h('span', { class: 'pill', text: 'Uses artifacts' }),
        h('div', { class: 'sub', text: `Not started automatically · from ${sources.join(', ')}${repos.length ? ` · in ${repos.join(', ')}` : ''}` })
      ),
      h(
        'ul',
        null,
        consumers
          .slice()
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((e) => h('li', null, link(e.definitionUrl, null, e.name, 'Open pipeline')))
      )
    );
  }

  function summaryText(summary) {
    const c = summary.counts;
    const parts = [];
    const add = (n, label) => n && parts.push(`${n} ${label}`);
    add(c.running, 'running');
    add(c.queued, 'queued');
    add(c.failed + c.canceled, 'failed');
    add(c.expired, 'expired');
    add(c.succeeded + c.partiallySucceeded, 'succeeded');
    add(c.notRun, 'not yet run');
    return parts.join(' · ');
  }

  /** PR Overview is the default tab (no `_a`) or `_a=overview`. */
  function isOverviewTab() {
    try {
      const a = new URL(location.href).searchParams.get('_a');
      return !a || a.toLowerCase() === 'overview';
    } catch (_) {
      return true;
    }
  }

  function visible(el) {
    return !!(el && el.getClientRects().length);
  }

  /** Where to insert the card: before the Overview's Description card, else before its first card. */
  function findAnchor(host) {
    const cards = [...document.querySelectorAll('.bolt-card')].filter((c) => visible(c) && !c.contains(host));
    for (const c of cards) {
      const title = c.querySelector('.bolt-header-title, .bolt-card-header h2, .bolt-card-header h3, h2, h3');
      if (title && /^\s*description\s*$/i.test(title.textContent || '')) return c;
    }
    const scope = document.querySelector('.repos-pr-details-page, [class*="pr-details"], [role="main"]');
    const first = cards.find((c) => !scope || scope.contains(c));
    return first || null;
  }

  function create(options) {
    const opts = options || {};
    let collapsed = !!opts.collapsed;
    let placement = opts.placement === 'floating' ? 'floating' : 'auto';
    let active = false;
    let since = 0;
    let observer = null;
    let pending = null;

    const host = document.createElement('dwmp-panel');
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.append(h('style', { text: CSS }));
    const summaryEl = h('span', { class: 'summary' });
    const bodyEl = h('div', { class: 'body' });
    const ftrEl = h('div', { class: 'ftr' });
    const toggleBtn = h('button', { class: 'btn', title: 'Collapse / expand', 'aria-label': 'Collapse or expand', text: collapsed ? '⌄' : '⌃' });
    const card = h(
      'div',
      { class: `card${collapsed ? ' collapsed' : ''}`, role: 'region', 'aria-label': 'Pipelines' },
      h(
        'div',
        { class: 'hdr' },
        h('span', { class: 'title', text: 'Pipelines' }),
        summaryEl,
        h('button', { class: 'btn', title: 'Refresh', 'aria-label': 'Refresh', text: '⟳', onclick: () => opts.onRefresh && opts.onRefresh() }),
        toggleBtn
      ),
      bodyEl,
      ftrEl
    );
    toggleBtn.addEventListener('click', () => {
      collapsed = !collapsed;
      card.classList.toggle('collapsed', collapsed);
      toggleBtn.textContent = collapsed ? '⌄' : '⌃';
      if (opts.onToggle) opts.onToggle(collapsed);
    });
    shadow.append(card);

    function setFloating(on) {
      card.classList.toggle('floating', on);
    }

    /** Puts the card in the Overview (or floating fallback); removes it on other tabs. */
    function place() {
      if (!active || !document.body) return;
      if (placement !== 'floating' && !isOverviewTab()) {
        host.remove();
        return;
      }
      if (placement === 'floating') {
        setFloating(true);
        if (host.parentElement !== document.body) document.body.append(host);
        return;
      }
      const anchor = findAnchor(host);
      if (anchor) {
        setFloating(false);
        if (host.nextElementSibling !== anchor || host.parentElement !== anchor.parentElement) {
          anchor.parentElement.insertBefore(host, anchor);
        }
        return;
      }
      // Overview not rendered yet: wait briefly before falling back to a floating card.
      if (!host.isConnected && Date.now() - since > 4000) {
        setFloating(true);
        document.body.append(host);
      }
    }

    function schedulePlace() {
      if (pending) return;
      pending = setTimeout(() => {
        pending = null;
        place();
      }, 150);
    }

    let footerBase = '';
    let progressText = '';
    let throttleUntil = 0;
    let throttleTimer = null;
    const throttleText = () => {
      const secs = Math.ceil((throttleUntil - Date.now()) / 1000);
      return secs > 0 ? `Azure DevOps is rate-limiting requests; paused, resuming in ${secs}s` : '';
    };
    const updateFooter = () => {
      ftrEl.textContent = [footerBase, throttleText(), progressText].filter(Boolean).join(' · ');
    };

    return {
      activate() {
        if (!active) {
          active = true;
          since = Date.now();
          observer = new MutationObserver(() => {
            if (!host.isConnected || card.classList.contains('floating')) schedulePlace();
          });
          // Started at document_start, so <body> may not exist yet; watch the whole document.
          observer.observe(document.documentElement, { childList: true, subtree: true });
        }
        place();
      },
      relocate() {
        place();
      },
      setPlacement(p) {
        placement = p === 'floating' ? 'floating' : 'auto';
        place();
      },
      reset() {
        summaryEl.textContent = '';
        bodyEl.replaceChildren(h('div', { class: 'empty', text: 'Loading pipelines…' }));
        footerBase = '';
        progressText = '';
        updateFooter();
      },
      setProgress(p) {
        if (!p) progressText = '';
        else if (p.error) progressText = `Pipeline discovery failed: ${p.error}`;
        else if (p.slow) {
          progressText =
            `Reading pipeline YAML… ${p.done}/${p.total} — large repo, reading slowly to stay under ` +
            'Azure DevOps rate limits. Keep this tab open to finish (progress is saved); ' +
            'after-merge pipelines may be missing until then.';
        } else progressText = `Reading pipeline YAML… ${p.done}/${p.total}`;
        updateFooter();
      },
      /** untilMs: epoch ms when requests resume, or 0 when not throttled. */
      setThrottle(untilMs) {
        throttleUntil = untilMs || 0;
        clearInterval(throttleTimer);
        throttleTimer = null;
        if (throttleUntil > Date.now()) {
          throttleTimer = setInterval(() => {
            if (throttleUntil <= Date.now()) {
              clearInterval(throttleTimer);
              throttleTimer = null;
            }
            updateFooter();
          }, 1000);
        }
        updateFooter();
      },
      showLoading() {
        if (!bodyEl.childNodes.length) bodyEl.replaceChildren(h('div', { class: 'empty', text: 'Loading pipelines…' }));
      },
      render(model, { cached = false } = {}) {
        const now = Date.now();
        summaryEl.textContent = summaryText(model.summary);
        const main = model.entries.filter((e) => !e.consumer);
        const consumers = model.entries.filter((e) => e.consumer);
        const rows = main.length
          ? main.map((e) => renderEntry(e, now, model.pr))
          : [h('div', { class: 'empty', text: 'No pipelines found for this PR yet.' })];
        if (consumers.length) rows.push(renderConsumers(consumers));
        bodyEl.replaceChildren(...rows);
        const parts = [cached ? 'Refreshing…' : `Updated ${new Date(model.generatedAt).toLocaleTimeString()}`];
        if (!model.graphReady) parts.push('reading pipeline YAML');
        if (model.crossRepo && model.crossRepo.pending) parts.push('searching other repos…');
        else if (model.crossRepo && !model.crossRepo.error && !model.crossRepo.found) {
          parts.push('Code Search: nothing found in other repos');
        }
        if (model.crossRepo && model.crossRepo.hiddenDisabled) {
          parts.push(`${model.crossRepo.hiddenDisabled} disabled pipeline${model.crossRepo.hiddenDisabled === 1 ? '' : 's'} in other repos hidden`);
        }
        if (model.crossRepo && model.crossRepo.error) parts.push(`other repos not searched: ${model.crossRepo.error}`);
        if (model.warnings && model.warnings.length) parts.push(model.warnings.join(' | '));
        footerBase = parts.join(' · ');
        updateFooter();
        place();
      },
      renderError(err) {
        const msg = (err && err.message) || String(err);
        bodyEl.replaceChildren(h('div', { class: 'err', text: `Could not load pipelines: ${msg}` }));
        footerBase = `Failed at ${new Date().toLocaleTimeString()}`;
        updateFooter();
        place();
      },
      unmount() {
        active = false;
        if (observer) observer.disconnect();
        observer = null;
        host.remove();
      },
    };
  }

  root.DWMP = root.DWMP || {};
  root.DWMP.panel = { create, fmtDuration };
})(typeof globalThis !== 'undefined' ? globalThis : this);
