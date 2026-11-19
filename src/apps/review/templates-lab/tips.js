(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const { request } = window.templatesLab;
  const url = '/api/templates-lab/loading-tips';
  // Category -> id suffix of its text box and line count; this is also the order tips are saved in.
  const categories = { tip: 'Tip', history: 'History', fact: 'Fact', humour: 'Humour' };
  const box = category => $('tipsText' + categories[category]);
  const lines = category => box(category).value.split('\n').map(line => line.trim()).filter(Boolean);
  // The box texts as last loaded from the server; null until the first load succeeds.
  let loaded = null, edited = false, busy = false;

  function update() {
    for (const category of Object.keys(categories)) {
      const count = lines(category).length;
      $('tipsCount' + categories[category]).textContent = count + (count === 1 ? ' line' : ' lines');
    }
    $('saveTipsBtn').disabled = busy || !loaded || Object.keys(categories).every(category => box(category).value === loaded[category]);
    // Also offered when the set could not be loaded: restoring is the way out of a broken edited file.
    $('restoreTipsBtn').disabled = busy || (!edited && !!loaded);
  }
  function show(set) {
    loaded = {};
    for (const category of Object.keys(categories)) {
      loaded[category] = set.tips.filter(tip => tip.category === category).map(tip => tip.text).join('\n');
      box(category).value = loaded[category];
    }
    edited = set.edited;
    $('tipsState').textContent = edited ? 'Edited, saved ' + new Date(set.updatedAt).toLocaleString() : 'Built-in set';
  }
  /** Runs a server call and shows the set it answers with; on failure the boxes keep the user's text. */
  async function run(call) {
    busy = true;
    $('tipsError').hidden = true;
    update();
    try {
      show(await call());
    } catch (error) {
      if (!loaded) $('tipsState').textContent = 'Not loaded';
      $('tipsError').textContent = error.message;
      $('tipsError').hidden = false;
    } finally {
      busy = false;
      update();
    }
  }

  for (const category of Object.keys(categories)) box(category).addEventListener('input', update);
  $('saveTipsBtn').addEventListener('click', () => run(() => request(url, {
    tips: Object.keys(categories).flatMap(category => lines(category).map(text => ({ category, text })))
  }, 'PUT')));
  $('restoreTipsBtn').addEventListener('click', () => {
    if (window.confirm('Restore the built-in loading tips? The edited set will be deleted.')) run(() => request(url, undefined, 'DELETE'));
  });
  run(() => request(url));
})();
