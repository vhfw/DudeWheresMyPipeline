(function (root) {
  'use strict';

  /**
   * Parses an Azure DevOps pull request URL.
   * Supports:
   *   https://dev.azure.com/{org}/{project}/_git/{repo}/pullrequest/{id}
   *   https://{org}.visualstudio.com[/DefaultCollection]/{project}/_git/{repo}/pullrequest/{id}
   *   ...and the project-less form /_git/{repo}/pullrequest/{id} (repo named like the project).
   * Path segments are kept URL-encoded so they can be reused in REST URLs.
   */
  function parse(href) {
    let url;
    try {
      url = new URL(href);
    } catch (_) {
      return null;
    }
    if (url.protocol !== 'https:') return null;

    const host = url.hostname.toLowerCase();
    const segs = url.pathname.split('/').filter(Boolean);
    let orgBase;
    let org;

    if (host === 'dev.azure.com') {
      if (segs.length === 0) return null;
      org = decodeURIComponent(segs[0]);
      orgBase = `${url.origin}/${segs.shift()}`;
    } else if (host.endsWith('.visualstudio.com')) {
      org = host.slice(0, -'.visualstudio.com'.length);
      orgBase = url.origin;
      if (segs[0] && segs[0].toLowerCase() === 'defaultcollection') {
        orgBase += `/${segs.shift()}`;
      }
    } else {
      return null;
    }

    const gitIdx = segs.findIndex((s) => s.toLowerCase() === '_git');
    if (gitIdx !== 0 && gitIdx !== 1) return null;

    const repo = segs[gitIdx + 1];
    const marker = segs[gitIdx + 2];
    const idSeg = segs[gitIdx + 3];
    if (!repo || !marker || marker.toLowerCase() !== 'pullrequest' || !/^\d+$/.test(idSeg || '')) {
      return null;
    }

    const project = gitIdx === 1 ? segs[0] : repo;
    const prId = Number(idSeg);
    const projectBase = `${orgBase}/${project}`;

    return {
      org,
      orgBase,
      project,
      repo,
      prId,
      projectBase,
      key: `${orgBase}|${project}|${repo}|${prId}`.toLowerCase(),
    };
  }

  const api = { parse };
  root.DWMP = root.DWMP || {};
  root.DWMP.prContext = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
