(function () {
  'use strict';

  const DEFAULTS = {
    pollSeconds: 20,
    idlePollSeconds: 60,
    showStages: true,
    discoverDownstream: true,
    crossRepo: true,
    placement: 'auto',
  };
  const $ = (id) => document.getElementById(id);

  chrome.storage.sync.get(DEFAULTS, (s) => {
    $('pollSeconds').value = s.pollSeconds;
    $('idlePollSeconds').value = s.idlePollSeconds;
    $('showStages').checked = s.showStages !== false;
    $('discoverDownstream').checked = s.discoverDownstream !== false;
    $('crossRepo').checked = s.crossRepo !== false;
    $('placement').value = s.placement === 'floating' ? 'floating' : 'auto';
  });
  // Remove a token saved by an earlier version; Code Search now uses the browser sign-in only.
  chrome.storage.local.remove('searchPat');

  $('save').addEventListener('click', () => {
    const values = {
      pollSeconds: Math.max(5, Number($('pollSeconds').value) || DEFAULTS.pollSeconds),
      idlePollSeconds: Math.max(10, Number($('idlePollSeconds').value) || DEFAULTS.idlePollSeconds),
      showStages: $('showStages').checked,
      discoverDownstream: $('discoverDownstream').checked,
      crossRepo: $('crossRepo').checked,
      placement: $('placement').value === 'floating' ? 'floating' : 'auto',
    };
    chrome.storage.sync.set(values, () => {
      $('status').textContent = 'Saved';
      setTimeout(() => ($('status').textContent = ''), 1500);
    });
  });
})();
