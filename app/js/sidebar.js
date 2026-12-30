(function () {
  'use strict';

  var COINS = ['bitcoin', 'ethereum', 'solana', 'binancecoin'];
  var MARKET_EVERY = 45 * 1000;
  var NEWS_EVERY = 2 * 60 * 1000;

  var cache = { market: null, marketAt: 0, fng: null, news: null, newsAt: 0 };

  function h(tag, attrs, kids) {
    var n = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      if (k === 'class') n.className = attrs[k];
      else if (k === 'html') n.innerHTML = attrs[k];
      else n.setAttribute(k, attrs[k]);
    });
    (kids || []).forEach(function (c) {
      if (c == null) return;
      n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return n;
  }

  function getJson(url, ms) {
    var ctl = new AbortController();
    var t = setTimeout(function () { ctl.abort(); }, ms || 12000);
    return fetch(url, { signal: ctl.signal }).then(function (r) {
      clearTimeout(t);
      if (!r.ok) throw new Error('http ' + r.status);
      return r.json();
    }, function (e) { clearTimeout(t); throw e; });
  }

  function money(v) {
    if (v >= 1000) return '$' + v.toLocaleString('en-US', { maximumFractionDigits: 0 });
    if (v >= 1) return '$' + v.toFixed(2);
    return '$' + v.toPrecision(3);
  }

  function spark(points, up) {
    if (!points || points.length < 2) return '';
    var step = Math.ceil(points.length / 40);
    var p = points.filter(function (_, i) { return i % step === 0; });
    var lo = Math.min.apply(null, p), hi = Math.max.apply(null, p);
    var w = 72, hh = 26, rng = hi - lo || 1;
    var d = p.map(function (v, i) {
      return (i ? 'L' : 'M') + (i * w / (p.length - 1)).toFixed(1) + ' ' + (hh - 2 - (v - lo) / rng * (hh - 4)).toFixed(1);
    }).join(' ');
    return '<svg viewBox="0 0 ' + w + ' ' + hh + '" width="' + w + '" height="' + hh + '" aria-hidden="true">' +
      '<path d="' + d + '" fill="none" stroke="' + (up ? 'var(--color-success)' : 'var(--color-error)') +
      '" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  }

  function ago(ts) {
    var s = Math.max(1, Math.floor(Date.now() / 1000 - ts));
    if (s < 3600) return Math.max(1, Math.round(s / 60)) + 'm ago';
    if (s < 86400) return Math.round(s / 3600) + 'h ago';
    return Math.round(s / 86400) + 'd ago';
  }

  function marketCard() {
    var list = h('div', { class: 'mk-list' });
    var foot = h('span', { class: 'side-foot' }, ['Loading prices…']);
    var fngBox = h('div', { class: 'fng' });
    var card = h('section', { class: 'card side-card' }, [
      h('div', { class: 'card-head' }, [
        h('h2', { class: 'card-title' }, ['Market']),
        h('span', { class: 'live' }, [h('i'), 'live']),
      ]),
      list, fngBox, foot,
    ]);

    function draw() {
      if (!cache.market) return;
      list.innerHTML = '';
      cache.market.forEach(function (c) {
        var ch = c.price_change_percentage_24h || 0;
        var up = ch >= 0;
        list.appendChild(h('div', { class: 'mk-row' }, [
          h('div', { class: 'mk-name' }, [
            h('img', { src: c.image, alt: '', width: '24', height: '24' }),
            h('div', null, [h('strong', null, [c.symbol.toUpperCase()]), h('span', null, [c.name])]),
          ]),
          h('div', { class: 'mk-spark', html: spark(c.sparkline_in_7d && c.sparkline_in_7d.price, up) }),
          h('div', { class: 'mk-price' }, [
            h('strong', null, [money(c.current_price)]),
            h('span', { class: up ? 'up' : 'down' }, [(up ? '+' : '') + ch.toFixed(2) + '%']),
          ]),
        ]));
      });
      var t = new Date(cache.marketAt);
      foot.textContent = 'CoinGecko · updated ' + t.toLocaleTimeString('en-GB');
    }
    function drawFng() {
      if (!cache.fng) return;
      var v = Number(cache.fng.value);
      fngBox.innerHTML = '';
      fngBox.appendChild(h('div', { class: 'fng-top' }, [
        h('span', { class: 'stat-label' }, ['Fear & Greed']),
        h('strong', null, [cache.fng.value_classification + ' · ' + v]),
      ]));
      fngBox.appendChild(h('div', { class: 'fng-bar' }, [h('i', { style: 'left:' + Math.min(98, Math.max(2, v)) + '%' })]));
    }

    function load() {
      if (Date.now() - cache.marketAt < MARKET_EVERY - 1000 && cache.market) { draw(); drawFng(); return; }
      getJson('https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&ids=' + COINS.join(',') +
        '&order=market_cap_desc&sparkline=true&price_change_percentage=24h').then(function (d) {
        cache.market = d; cache.marketAt = Date.now(); draw();
      }).catch(function () {
        if (!cache.market) foot.textContent = 'Prices unavailable right now';
      });
      getJson('https://api.alternative.me/fng/').then(function (d) {
        cache.fng = d.data[0]; drawFng();
      }).catch(function () {});
    }
    draw(); drawFng();
    load();
    var timer = setInterval(function () {
      if (!card.isConnected) { clearInterval(timer); return; }
      cache.marketAt = 0; load();
    }, MARKET_EVERY);
    return card;
  }

  function fetchNews() {
    return zenithArticles().catch(function () {
      return getJson('/api/news', 30000).then(function (d) {
        if (!d.items || !d.items.length) throw new Error('empty');
        return d.items;
      });
    });
  }

  function zenithArticles() {
    return getJson('https://platform.zenith.network/api/public/website-cms/articles', 15000).then(function (d) {
      var items = (Array.isArray(d) ? d : []).map(function (a) {
        var slug = a.slug && a.slug.current;
        if (!a.title || !slug) return null;
        return { title: a.title, url: 'https://zenith.network/resources/blog/' + slug, source: 'Zenith', ts: Date.parse(a.publishedAt || '') / 1000 || 0 };
      }).filter(function (x) { return x; });
      items.sort(function (a, b) { return b.ts - a.ts; });
      if (!items.length) throw new Error('empty');
      return items;
    });
  }

  function newsCard() {
    var list = h('div', { class: 'news-list' }, [h('div', { class: 'empty' }, ['Loading headlines…'])]);
    var card = h('section', { class: 'card side-card' }, [
      h('div', { class: 'card-head' }, [
        h('h2', { class: 'card-title' }, ['Zenith news']),
        h('span', { class: 'live' }, [h('i'), 'auto refresh']),
      ]),
      list,
    ]);

    function draw() {
      list.innerHTML = '';
      if (!cache.news || !cache.news.length) {
        list.appendChild(h('div', { class: 'empty' }, ['Zenith headlines are not available right now, retrying automatically']));
        return;
      }
      cache.news.slice(0, 7).forEach(function (n) {
        list.appendChild(h('a', { class: 'news-item', href: n.url, target: '_blank', rel: 'noopener noreferrer' }, [
          h('span', { class: 'news-title' }, [n.title]),
          h('span', { class: 'news-meta' }, [n.source + (n.ts ? ' · ' + ago(n.ts) : '')]),
        ]));
      });
    }
    var retryTimer = null;
    function load() {
      if (cache.news && Date.now() - cache.newsAt < NEWS_EVERY - 1000) { draw(); return; }
      fetchNews().then(function (items) {
        if (items.length) {
          cache.news = items;
          cache.newsAt = Date.now();
          if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
        }
        draw();
      }).catch(function () {
        draw();
        if ((!cache.news || !cache.news.length) && !retryTimer) {
          retryTimer = setTimeout(function () {
            retryTimer = null;
            if (card.isConnected) { cache.newsAt = 0; load(); }
          }, 60000);
        }
      });
    }
    if (cache.news) draw();
    load();
    var timer = setInterval(function () {
      if (!card.isConnected) { clearInterval(timer); return; }
      cache.newsAt = 0; load();
    }, NEWS_EVERY);
    return card;
  }

  window.SIDEBAR = {
    create: function () {
      return h('aside', { class: 'side-col', 'aria-label': 'Market and news' }, [
        marketCard(), newsCard(),
      ]);
    },
  };
})();
