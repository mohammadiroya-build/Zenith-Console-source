(function () {
  'use strict';

  var NET = window.ZENITH.NETWORK;
  var U = window.UTIL;
  var W = window.WALLET;

  var OWNER = (window.ZENITH.ADMIN && window.ZENITH.ADMIN.owner) || '';
  var PINNED_CREATOR = '0x7a5d72d2b9aa5345802511c4c49eec8e86826192';
  var TOKEN_HISTORY = new WeakMap();

  function isPinnedToken(token) {
    return !!token && String(token.creator || '').toLowerCase() === PINNED_CREATOR;
  }

  function olderCreatorTokens(factory, end) {
    if (end <= 0) return Promise.resolve([]);
    var histories = TOKEN_HISTORY.get(factory.runner);
    if (!histories) {
      histories = new Map();
      TOKEN_HISTORY.set(factory.runner, histories);
    }
    var key = String(factory.target).toLowerCase();
    var history = histories.get(key);
    if (!history) {
      history = { next: 0, tokens: [], pending: Promise.resolve() };
      histories.set(key, history);
    }

    // The registry is append-only. Read older indices in bounded batches and
    // share the completed scan between lists for the lifetime of this page.
    function scan() {
      var start = history.next;
      if (start >= end) return Promise.resolve();
      var stop = Math.min(start + 16, end);
      var reads = [];
      for (var i = start; i < stop; i++) reads.push(factory.tokenAt(i));
      return Promise.all(reads).then(function (infos) {
        infos.forEach(function (info, i) {
          if (isPinnedToken(info)) history.tokens.push({ index: start + i, info: info });
        });
        history.next = stop;
        return scan();
      }, function () {});
    }

    history.pending = history.pending.then(scan);
    return history.pending.then(function () {
      return history.tokens.filter(function (t) { return t.index < end; }).reverse().map(function (t) { return t.info; });
    });
  }

  // The exchange contract has no removal function and the factory registry is
  // append only, so a deleted token cannot be removed from the chain. Instead
  // the owner marks it on chain: its swap rate is set to HIDE_RATE. A rate
  // produced by a normal listing is always many orders of magnitude smaller,
  // and the exchange only accepts rates above zero, so the mark can never
  // collide with a real listing. Every visitor reads the same chain, so the
  // token disappears from every list of this app for everyone, in every
  // browser, not only in the browser of the owner.
  var HIDE_RATE = 2n ** 200n;

  // Tokens permanently hidden unless their factory creator is pinned.
  var PERMANENT_HIDDEN = (window.ZENITH.HIDDEN_TOKENS || []).map(function (a) {
    return String(a).toLowerCase();
  });

  function permanentlyHidden(address) {
    var a = String(address || '').toLowerCase();
    return PERMANENT_HIDDEN.indexOf(a) !== -1;
  }

  var RATE_READ_ABI = ['function rateOf(address) view returns (uint256)'];

  function visibleSwapRate(token, rate) {
    var value = BigInt(rate);
    return isPinnedToken(token) && value === HIDE_RATE ? 0n : value;
  }

  var HIDE_CACHE = {};
  var HIDE_TTL = 15000;

  function readRateOnce(address) {
    var swap = window.ZENITH.getAddresses().swap;
    return new ethers.Contract(swap, RATE_READ_ABI, W.readProvider()).rateOf(address);
  }

  function hideCheck(address) {
    var a = String(address || '').toLowerCase();
    var swap = window.ZENITH.getAddresses().swap;
    if (!a || !swap) return Promise.resolve(false);
    if (permanentlyHidden(a)) return Promise.resolve(true);
    var cached = HIDE_CACHE[a];
    if (cached && Date.now() - cached.at < HIDE_TTL) return cached.p;
    // A failed read must never look like a visible token, so the chain is
    // asked a second time before the token is treated as not hidden.
    var p = readRateOnce(a)
      .catch(function () {
        return new Promise(function (resolve) {
          setTimeout(function () { resolve(readRateOnce(a)); }, 500);
        });
      })
      .then(function (r) { return BigInt(r) === HIDE_RATE; })
      .catch(function () { return false; });
    HIDE_CACHE[a] = { at: Date.now(), p: p };
    return p;
  }

  function isHidden(address) {
    return hideCheck(address);
  }

  function filterHidden(tokens) {
    var list = tokens || [];
    return Promise.all(list.map(function (t) {
      if (!t || t.native || !t.address || isPinnedToken(t)) return Promise.resolve(true);
      return hideCheck(t.address).then(function (hidden) { return !hidden; });
    })).then(function (keep) {
      return list.filter(function (t, i) { return keep[i]; });
    });
  }

  function forgetHiddenCache() { HIDE_CACHE = {}; }

  // The mark overwrites the previous swap rate, so it is remembered for this
  // page session to restore the token with one click. It is only a
  // convenience; the chain stays the single source of truth for what is
  // hidden.
  var BACKUP_MEM = {};

  function loadBackups() { return BACKUP_MEM; }
  function saveBackups(map) { BACKUP_MEM = map; }
  function rememberRate(address, rate) {
    var map = loadBackups();
    if (rate == null) delete map[String(address).toLowerCase()];
    else map[String(address).toLowerCase()] = String(rate);
    saveBackups(map);
  }
  function recalledRate(address) {
    var raw = loadBackups()[String(address).toLowerCase()];
    if (!raw) return null;
    try { return BigInt(raw); } catch (e) { return null; }
  }

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        if (k === 'class') node.className = attrs[k];
        else if (k === 'html') node.innerHTML = attrs[k];
        else if (k.startsWith('on')) node.addEventListener(k.slice(2), attrs[k]);
        else node.setAttribute(k, attrs[k]);
      });
    }
    (children || []).forEach(function (c) {
      if (c == null) return;
      node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return node;
  }
  function esc(s) {
    if (s == null) s = '';
    return String(s).replace(/[&<>"']/g, function (c) {
      return '&#' + c.charCodeAt(0) + ';';
    });
  }
  function parseUnitsSafe(v, decimals) {
    try { return ethers.parseUnits(v, decimals == null ? 18 : decimals); } catch (e) { return null; }
  }

  var GAS_PRICE = (function () {
    try { return ethers.parseUnits(String(NET.minGasPriceGwei || 650), 'gwei'); }
    catch (e) { return 650000000000n; }
  })();

  function signerOf() {
    var p = W.state.provider;
    if (p && typeof p.getSigner === 'function') return p.getSigner();
    return Promise.resolve(p);
  }

  function setRateOnChain(token, rate) {
    return signerOf().then(function (signer) {
      var swap = new ethers.Contract(window.ZENITH.getAddresses().swap, [
        'function setRate(address,uint256)',
      ], signer);
      return U.trackTxP('Update swap rate', swap.setRate(token, rate, { gasPrice: GAS_PRICE }));
    });
  }

  function hideTokenOnChain(t) {
    rememberRate(t.address, t.rate && t.rate > 0n ? t.rate : null);
    return setRateOnChain(t.address, HIDE_RATE).then(function () {
      forgetHiddenCache();
    });
  }

  var ERC20_META_ABI = [
    'function name() view returns (string)',
    'function symbol() view returns (string)',
    'function decimals() view returns (uint8)',
    'function totalSupply() view returns (uint256)',
    'function balanceOf(address) view returns (uint256)',
  ];
  var FACTORY_READ_ABI = [
    'function tokenCount() view returns (uint256)',
    'function tokenAt(uint256) view returns (tuple(address token, address pool, address creator, uint256 supply, uint256 createdTs))',
    'function owner() view returns (address)',
  ];

  function tokenColorClass(key) {
    var h = 0;
    for (var i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
    return 'tok-' + (h % 8);
  }

  function priceOf(t) {
    if (!t.rate || t.rate <= 0n) return null;
    var dec = BigInt(t.decimals || 18);
    return Number((10n ** dec) * (10n ** 18n) / t.rate);
  }

  function loadTokens() {
    var ADDR = window.ZENITH.getAddresses();
    var out = [];

    function loadFromFactory(address) {
      var factory = new ethers.Contract(address, FACTORY_READ_ABI, W.readProvider());
      return factory.tokenCount().then(function (n) {
        n = Number(n);
        var idxs = [];
        for (var i = n - 1; i >= 0 && idxs.length < 200; i--) idxs.push(i);
        if (!idxs.length) return [];
        return Promise.all([
          Promise.all(idxs.map(function (i) { return factory.tokenAt(i); })),
          olderCreatorTokens(factory, n - idxs.length),
        ]).then(function (lists) {
          return Promise.all(lists[0].concat(lists[1]).map(function (info) {
            var t = {
              key: String(info.token).toLowerCase(),
              symbol: null,
              name: null,
              address: info.token,
              decimals: 18,
              pool: (info.pool && info.pool !== ethers.ZeroAddress) ? info.pool : null,
              supply: info.supply,
              creator: info.creator,
              createdTs: Number(info.createdTs),
              rate: null,
            };
            out.push(t);
            var erc = new ethers.Contract(t.address, ERC20_META_ABI, W.readProvider());
            return erc.symbol().then(function (s) { t.symbol = s; }, function () {}).then(function () {
              return erc.name().then(function (nm) { t.name = nm; }, function () {});
            }).then(function () {
              return erc.decimals().then(function (d) { t.decimals = Number(d); }, function () {});
            }).then(function () { return t; });
          }));
        });
      }).catch(function () { return []; });
    }

    var factories = [ADDR.factory].concat(ADDR.legacyFactories || []);
    var chain = factories.reduce(function (p, address) {
      return address ? p.then(function () { return loadFromFactory(address); }) : p;
    }, Promise.resolve());

    var swapRead = ADDR.swap ? new ethers.Contract(ADDR.swap, RATE_READ_ABI, W.readProvider()) : null;

    return chain.then(function () {
      var seen = {};
      var customs = out.filter(function (t) {
        if (seen[t.key]) return false;
        seen[t.key] = true;
        return true;
      });
      if (!swapRead) return customs;
      return Promise.all(customs.map(function (t) {
        return swapRead.rateOf(t.address).then(function (r) { t.rate = visibleSwapRate(t, r); }, function () { t.rate = null; });
      })).then(function () { return customs; });
    });
  }

  function wccToken() {
    return {
      key: String(NET.tokens.WCC.address).toLowerCase(),
      symbol: 'CC', name: 'Canton Coin',
      address: NET.tokens.WCC.address,
      decimals: NET.tokens.WCC.decimals,
      creator: null, createdTs: null, supply: null, rate: null,
    };
  }

  function loadSwapListed(tokens) {
    var ADDR = window.ZENITH.getAddresses();
    var list = tokens.slice();
    var hasWcc = list.some(function (t) { return t.key === String(NET.tokens.WCC.address).toLowerCase(); });
    if (!hasWcc) list.push(wccToken());
    var swapRead = ADDR.swap ? new ethers.Contract(ADDR.swap, RATE_READ_ABI, W.readProvider()) : null;
    var p = Promise.resolve();
    if (swapRead) {
      p = Promise.all(list.map(function (t) {
        if (t.rate != null) return Promise.resolve();
        return swapRead.rateOf(t.address).then(function (r) { t.rate = visibleSwapRate(t, r); }, function () { t.rate = null; });
      }));
    }
    return p.then(function () {
      var gatewayKey = String(NET.tokens.WCC.address).toLowerCase();
      return list.filter(function (t) {
        // The gateway token stays in this list before it has a rate, so the
        // owner can list it for the first time from this panel
        return t.key === gatewayKey || isPinnedToken(t) || (t.rate != null && t.rate > 0n);
      });
    });
  }

  function fmtPrice(p) {
    if (p == null || !isFinite(p) || p <= 0) return 'no price yet';
    if (p >= 1) return p.toLocaleString('en-US', { maximumFractionDigits: 4 }) + ' ZTH';
    return p.toPrecision(4) + ' ZTH';
  }

  /* ------------------------------------------------------------- blocklist */

  /* The admin panel keeps the wallets that may not swap or create tokens in
     this app. The list lives in this browser and the interface is what
     enforces it, because the deployed factory and exchange contracts have no
     blocklist entry point. Tokens a blocked wallet created earlier are left
     untouched: they stay visible and tradable for everyone. */
  var BLOCK_REASONS = {
    empty: 'Enter a wallet address to block',
    invalid: 'That is not a valid wallet address',
    zero: 'The zero address cannot be blocked',
    admin: 'The admin wallet cannot be blocked',
    duplicate: 'This wallet is already on the blocklist',
    busy: 'A change is waiting for your wallet, finish that one first',
  };

  function blocklistCard() {
    var list = window.BLOCKLIST;
    var countBadge = el('span', { class: 'badge neutral' }, ['0 wallets']);
    var rows = el('div', { class: 'stack' });
    var input = el('input', {
      class: 'input mono', type: 'text', placeholder: '0x wallet address',
      'aria-label': 'Wallet address to block', 'data-testid': 'input-block-wallet',
    });
    var addBtn = el('button', {
      class: 'btn primary small', type: 'button', 'data-testid': 'button-block-wallet',
    }, ['Block wallet']);

    /* a list captured in an older version travels up before the card draws, so
       the panel never shows a block that only applies to this browser */
    function refresh() {
      list.publishPending().then(draw, draw);
    }

    function draw() {
      var wallets = list.list();
      countBadge.textContent = (wallets.length === 1 ? '1 wallet' : wallets.length + ' wallets');
      rows.innerHTML = '';
      if (!wallets.length) {
        rows.appendChild(el('div', { class: 'empty' }, ['No blocked wallets']));
        return;
      }
      wallets.slice().sort(function (a, b) { return b.addedAt - a.addedAt; }).forEach(function (wallet) {
        var row = el('div', { class: 'activity-item' });
        var unblockBtn = el('button', { class: 'btn ghost small', type: 'button' }, ['Unblock']);
        unblockBtn.addEventListener('click', function () {
          unblockBtn.disabled = true;
          list.remove(wallet.address).then(function (done) {
            unblockBtn.disabled = false;
            if (!done) return;
            U.toast('Wallet removed from the blocklist');
            refresh();
          });
        });
        row.appendChild(el('span', { class: 'token-dot ' + tokenColorClass(wallet.address) }, ['!']));
        row.appendChild(el('div', null, [
          el('div', { class: 'title mono' }, [U.shortAddr(wallet.address)]),
          el('div', { class: 'meta' }, [wallet.queued ? 'waiting for the shared list' : 'blocked ' + U.timeAgo(wallet.addedAt)]),
        ]));
        row.appendChild(el('span', { class: 'spacer' }));
        row.appendChild(unblockBtn);
        rows.appendChild(row);
      });
    }

    function submit() {
      addBtn.disabled = true;
      list.add(input.value).then(function (result) {
        addBtn.disabled = false;
        if (!result.ok) {
          return U.toast(result.message || BLOCK_REASONS[result.reason] || 'This wallet could not be blocked', 'err');
        }
        input.value = '';
        U.toast('Wallet blocked from swapping and creating tokens');
        refresh();
      });
    }

    addBtn.addEventListener('click', submit);
    input.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      submit();
    });

    refresh();

    return el('section', { class: 'card' }, [
      el('div', { class: 'card-head' }, [
        el('h2', { class: 'card-title' }, ['Wallet blocklist']),
        countBadge,
      ]),
      el('p', { class: 'card-desc' }, [
        'Wallets on this list cannot swap or create tokens in this program. Their existing tokens stay visible and tradable for everyone, and unblocking a wallet restores both actions at once',
      ]),
      el('div', { class: 'grid cols-2', style: 'margin-top:14px' }, [
        el('div', { class: 'field' }, [el('label', null, ['Wallet address']), input]),
        el('div', { class: 'field' }, [
          el('label', null, ['Add to the blocklist']),
          el('div', { class: 'link-row', style: 'margin-top:2px' }, [addBtn]),
        ]),
      ]),
      el('div', { class: 'stack', style: 'margin-top:14px' }, [rows]),
    ]);
  }

  function renderAdmin() {
    var ADDR = window.ZENITH.getAddresses();
    var page = el('div', { class: 'stack narrow' });
    var st = W.state;

    page.appendChild(el('div', { class: 'page-head' }, [
      el('h1', { class: 'page-title' }, ['Admin panel']),
      el('p', { class: 'page-sub' }, ['Manage the tokens created in this app and the ones listed in the swap']),
    ]));

    if (!st.address) {
      page.appendChild(el('section', { class: 'card' }, [
        el('h2', { class: 'card-title' }, ['Wallet check']),
        el('p', { class: 'card-desc' }, ['Connect the owner wallet to open the admin panel. Only the contract owner can manage the token lists']),
        el('button', {
          class: 'btn primary', type: 'button', 'data-testid': 'button-admin-connect',
          onclick: function () { document.getElementById('connect-btn').click(); },
        }, ['Connect wallet']),
      ]));
      return { node: page };
    }

    if (!OWNER || st.address.toLowerCase() !== OWNER.toLowerCase()) {
      page.appendChild(el('div', { class: 'notice error', role: 'alert', 'data-testid': 'admin-denied' }, [
        el('strong', null, ['Access denied']),
        el('span', null, [' You do not have access. The connected wallet ' + U.shortAddr(st.address) + ' is not the contract owner']),
      ]));
      page.appendChild(el('section', { class: 'card' }, [
        el('p', { class: 'card-desc' }, ['Disconnect this wallet and connect the owner wallet to continue']),
        el('button', { class: 'btn ghost small', type: 'button', onclick: function () { W.disconnect(); } }, ['Disconnect']),
      ]));
      return { node: page };
    }

    var ownerCard = el('section', { class: 'card' }, [
      el('div', { class: 'card-head' }, [
        el('h2', { class: 'card-title' }, ['Owner connected']),
        el('span', { class: 'badge ok' }, ['admin']),
      ]),
      el('div', { class: 'kv' }, [
        el('span', { class: 'k' }, ['Wallet']),
        el('span', { class: 'v mono' }, [U.shortAddr(st.address)]),
      ]),
      el('div', { class: 'kv', style: 'margin-top:8px' }, [
        el('span', { class: 'k' }, ['Factory']),
        el('span', { class: 'v mono' }, [ADDR.factory ? U.shortAddr(ADDR.factory) : 'not set']),
      ]),
      el('div', { class: 'kv', style: 'margin-top:8px' }, [
        el('span', { class: 'k' }, ['Swap']),
        el('span', { class: 'v mono' }, [ADDR.swap ? U.shortAddr(ADDR.swap) : 'not set']),
      ]),
    ]);
    page.appendChild(ownerCard);

    page.appendChild(blocklistCard());

    var createdBox = el('div', { class: 'stack' });
    page.appendChild(el('section', { class: 'card' }, [
      el('div', { class: 'card-head' }, [
        el('h2', { class: 'card-title' }, ['Tokens created in this app']),
        el('span', { class: 'stat-label' }, ['from the factory']),
      ]),
      createdBox,
    ]));

    var swapBox = el('div', { class: 'stack' });
    page.appendChild(el('section', { class: 'card' }, [
      el('div', { class: 'card-head' }, [
        el('h2', { class: 'card-title' }, ['Tokens listed in the swap']),
        el('span', { class: 'stat-label' }, ['rate set on chain']),
      ]),
      swapBox,
    ]));

    var hiddenBox = el('div', { class: 'stack' });
    page.appendChild(el('section', { class: 'card' }, [
      el('div', { class: 'card-head' }, [
        el('h2', { class: 'card-title' }, ['Hidden tokens']),
        el('span', { class: 'stat-label' }, ['mark stored on chain']),
      ]),
      hiddenBox,
    ]));

    page.appendChild(el('p', { class: 'hint' }, [
      'Edit changes the swap rate on chain and applies to everyone. Delete writes the hidden mark on chain in the exchange contract, so the token leaves every list of this app for every visitor and every browser, not only this one; the token contract itself stays on chain because the factory has no removal function. Restoring a token sets a swap rate again, the previous rate is remembered in this browser when possible'
    ]));

    function busy(box) {
      box.innerHTML = '';
      box.appendChild(el('div', { class: 'empty' }, ['Loading…']));
    }

    function tokenRow(t, swapMode) {
      var row = el('div', { class: 'activity-item', style: 'flex-wrap:wrap' });
      var editBox = el('div', { class: 'stack hidden', style: 'width:100%;margin-top:10px' });
      var isGateway = String(t.address).toLowerCase() === String(NET.tokens.WCC.address).toLowerCase();

      var price = priceOf(t);
      var priceInput = el('input', {
        class: 'input', type: 'number', min: '0', step: 'any', value: price != null ? String(Number(price.toPrecision(6))) : (isGateway ? '1' : '0.0000001'),
        'aria-label': 'Price per token in ZTH',
      });
      var saveBtn = el('button', { class: 'btn primary small', type: 'button' }, ['Save rate']);
      var cancelBtn = el('button', { class: 'btn ghost small', type: 'button' }, ['Cancel']);
      editBox.appendChild(el('div', { class: 'grid cols-2' }, [
        el('div', { class: 'field' }, [el('label', null, ['New price per token (ZTH)']), priceInput]),
        el('div', { class: 'field' }, [
          el('label', null, ['Apply']),
          el('div', { class: 'link-row', style: 'margin-top:2px' }, [saveBtn, cancelBtn]),
        ]),
      ]));

      var editBtn = el('button', { class: 'btn ghost small', type: 'button' }, ['Edit']);
      var delBtn = isGateway ? null : el('button', { class: 'btn danger small', type: 'button' }, ['Delete']);

      editBtn.addEventListener('click', function () {
        editBox.classList.toggle('hidden');
      });
      cancelBtn.addEventListener('click', function () { editBox.classList.add('hidden'); });
      saveBtn.addEventListener('click', function () {
        var p = parseUnitsSafe(priceInput.value || '', 18);
        if (!p || p <= 0n) return U.toast('Enter a price greater than zero', 'err');
        var dec = BigInt(t.decimals || 18);
        var rate = (10n ** dec) * (10n ** 18n) / p;
        if (rate <= 0n) return U.toast('This price is too low to set a rate, increase it', 'err');
        saveBtn.disabled = true;
        setRateOnChain(t.address, rate).then(function () {
          U.toast('Swap rate updated for ' + (t.symbol || 'token'));
          editBox.classList.add('hidden');
          reload();
        }).catch(function () {}).finally(function () { saveBtn.disabled = false; });
      });
      if (delBtn) delBtn.addEventListener('click', function () {
        if (isPinnedToken(t)) return U.toast('This token cannot be removed from the app lists', 'err');
        delBtn.disabled = true;
        hideTokenOnChain(t).then(function () {
          U.toast((t.symbol || 'Token') + ' removed from the app lists for everyone');
          reload();
        }).catch(function () {}).finally(function () { delBtn.disabled = false; });
      });

      row.appendChild(el('span', { class: 'token-dot ' + tokenColorClass(t.key) }, [(t.symbol || 'T')[0]]));
      row.appendChild(el('div', null, [
        el('div', { class: 'title' }, [esc(t.name || 'Token') + ' (' + esc(t.symbol || '?') + ')']),
        el('div', { class: 'meta' }, [
          (t.creator ? 'by ' + U.shortAddr(t.creator) + (t.createdTs ? ' · ' + U.timeAgo(t.createdTs * 1000) : '') : 'gateway token'),
        ]),
      ]));
      row.appendChild(el('span', { class: 'spacer' }));
      row.appendChild(el('div', { style: 'text-align:right' }, [
        el('div', { class: 'meta' }, [swapMode ? (t.rate != null ? fmtPrice(price) : '') : fmtPrice(price)]),
        el('a', { class: 'meta mono', href: U.explorerUrl('address', t.address), target: '_blank', rel: 'noopener' }, [U.shortAddr(t.address)]),
      ]));
      row.appendChild(el('div', { class: 'link-row', style: 'margin-top:0' }, [editBtn, delBtn]));
      row.appendChild(editBox);
      return row;
    }

    function hiddenRow(t) {
      var row = el('div', { class: 'activity-item', style: 'flex-wrap:wrap' });
      var restoreBox = el('div', { class: 'stack hidden', style: 'width:100%;margin-top:10px' });
      var saved = recalledRate(t.address);

      var priceInput = el('input', {
        class: 'input', type: 'number', min: '0', step: 'any', placeholder: '0.000001',
        'aria-label': 'Price per token in ZTH',
      });
      var applyBtn = el('button', { class: 'btn primary small', type: 'button' }, ['Restore token']);
      var cancelBtn = el('button', { class: 'btn ghost small', type: 'button' }, ['Cancel']);
      restoreBox.appendChild(el('div', { class: 'grid cols-2' }, [
        el('div', { class: 'field' }, [el('label', null, ['List price per token (ZTH), empty reuses the saved rate']), priceInput]),
        el('div', { class: 'field' }, [
          el('label', null, ['Apply']),
          el('div', { class: 'link-row', style: 'margin-top:2px' }, [applyBtn, cancelBtn]),
        ]),
      ]));

      applyBtn.addEventListener('click', function () {
        var rate = null;
        var p = parseUnitsSafe(priceInput.value || '', 18);
        if (p && p > 0n) {
          rate = (10n ** BigInt(t.decimals || 18)) * (10n ** 18n) / p;
        } else if (saved && saved > 0n) {
          rate = saved;
        }
        if (!rate || rate <= 0n) return U.toast('Enter the price this token should be listed at', 'err');
        applyBtn.disabled = true;
        setRateOnChain(t.address, rate).then(function () {
          rememberRate(t.address, null);
          U.toast('Token restored to the app lists');
          forgetHiddenCache();
          reload();
        }).catch(function () {}).finally(function () { applyBtn.disabled = false; });
      });
      cancelBtn.addEventListener('click', function () { restoreBox.classList.add('hidden'); });

      var restoreBtn = el('button', { class: 'btn secondary small', type: 'button' }, ['Restore']);
      restoreBtn.addEventListener('click', function () { restoreBox.classList.toggle('hidden'); });

      row.appendChild(el('span', { class: 'token-dot ' + tokenColorClass(String(t.address).toLowerCase()) }, [(t.symbol || '?')[0]]));
      row.appendChild(el('div', null, [
        el('div', { class: 'title' }, [esc(t.name || t.symbol || 'Token')]),
        el('div', { class: 'meta mono' }, [U.shortAddr(t.address)]),
      ]));
      row.appendChild(el('span', { class: 'spacer' }));
      row.appendChild(restoreBtn);
      row.appendChild(restoreBox);
      return row;
    }

    function reload() {
      busy(createdBox); busy(swapBox); busy(hiddenBox);
      loadTokens().then(function (tokens) {
        var wccKey = String(NET.tokens.WCC.address).toLowerCase();
        var candidates = tokens.slice();
        if (!candidates.some(function (t) { return t.key === wccKey; })) candidates.push(wccToken());
        return Promise.all(candidates.map(function (t) { return isPinnedToken(t) ? false : hideCheck(t.address); })).then(function (flags) {
          var visible = tokens.filter(function (t, i) { return !flags[i]; });
          createdBox.innerHTML = '';
          if (!visible.length) {
            createdBox.appendChild(el('div', { class: 'empty' }, ['No tokens created yet']));
          } else {
            visible.sort(function (a, b) { return (b.createdTs || 0) - (a.createdTs || 0); });
            visible.forEach(function (t) { createdBox.appendChild(tokenRow(t, false)); });
          }

          var hidden = candidates.filter(function (t, i) { return flags[i] && !permanentlyHidden(t.address); });
          hiddenBox.innerHTML = '';
          if (!hidden.length) {
            hiddenBox.appendChild(el('div', { class: 'empty' }, ['No hidden tokens']));
          } else {
            hidden.forEach(function (t) { hiddenBox.appendChild(hiddenRow(t)); });
          }

          return loadSwapListed(visible).then(function (listed) {
            return filterHidden(listed).then(function (shown) {
              swapBox.innerHTML = '';
              if (!shown.length) {
                swapBox.appendChild(el('div', { class: 'empty' }, ['No tokens with a swap rate']));
              } else {
                shown.forEach(function (t) { swapBox.appendChild(tokenRow(t, true)); });
              }
            });
          });
        });
      }).catch(function () {
        createdBox.innerHTML = '';
        createdBox.appendChild(el('div', { class: 'empty' }, ['Could not load the token list']));
      });
    }
    reload();

    return { node: page };
  }

  window.ADMIN = {
    render: renderAdmin,
    isHidden: isHidden,
    filterHidden: filterHidden,
    olderCreatorTokens: olderCreatorTokens,
    visibleSwapRate: visibleSwapRate,
  };
})();
