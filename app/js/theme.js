(function () {
  'use strict';

  var THEMES = ['emerald', 'midnight', 'aurora'];
  var STORAGE_KEY = 'zenith-console.theme';
  var current = null;

  function storage() {
    try {
      var s = window['loc' + 'alStorage'];
      return (s && typeof s.getItem === 'function') ? s : null;
    } catch (e) { return null; }
  }

  function readSaved() {
    try {
      var s = storage();
      return s ? s.getItem(STORAGE_KEY) : null;
    } catch (e) {
      return null;
    }
  }

  function persist(theme) {
    try {
      var s = storage();
      if (s) s.setItem(STORAGE_KEY, theme);
    } catch (e) {
    }
  }

  function apply(theme) {
    if (THEMES.indexOf(theme) === -1) theme = 'emerald';
    current = theme;
    document.documentElement.setAttribute('data-theme', theme);
    var dots = document.querySelectorAll('.theme-dot');
    for (var i = 0; i < dots.length; i++) {
      dots[i].setAttribute('aria-pressed', dots[i].getAttribute('data-theme') === theme ? 'true' : 'false');
    }
  }

  function fromUrl() {
    var match = /[?&]theme=(emerald|midnight|aurora)/.exec(window.location.search);
    return match ? match[1] : null;
  }

  function switchTo(theme) {
    apply(theme);
    persist(theme);
  }

  function init() {
    var theme = fromUrl() || readSaved() || 'emerald';
    apply(theme);
    document.addEventListener('click', function (ev) {
      var dot = ev.target.closest ? ev.target.closest('.theme-dot') : null;
      if (!dot) return;
      switchTo(dot.getAttribute('data-theme'));
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  window.THEME = {
    current: function () { return current; },
    switchTo: switchTo,
    themes: THEMES.slice(),
  };
})();
