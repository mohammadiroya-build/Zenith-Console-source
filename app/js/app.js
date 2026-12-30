(function () {
  'use strict';

  var NET = window.ZENITH.NETWORK;
  var U = window.UTIL;
  var W = window.WALLET;
  var C = window.ZENITH_CONTRACTS;
  var ADDR = null;
  var ALIASES = window.ZENITH.TOKEN_ALIASES || {};

  var app = document.getElementById('app');
  var currentPage = null;

  var PENDING_GIFTS = {};
  var PENDING_GIFTS_VIEW = null;

  function notifyGiftsChanged() {
    var v = PENDING_GIFTS_VIEW;
    if (v && document.body.contains(v.host)) {
      try { v.render(); } catch (e) {}
    }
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
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&', '<': '<', '>': '>', '"': '"', "'": '&#39;' }[c];
    });
  }
  function parseUnitsSafe(v, decimals) {
    try { return ethers.parseUnits(v, decimals == null ? 18 : decimals); } catch (e) { return null; }
  }
  function deadlineIn(minutes) {
    return BigInt(Math.floor(Date.now() / 1000) + minutes * 60);
  }

  function signerOf() {
    var p = W.state.provider;
    if (p && typeof p.getSigner === 'function') return p.getSigner();
    return Promise.resolve(p);
  }

  var GAS_PRICE = (function () {
    try { return ethers.parseUnits(String(NET.minGasPriceGwei || 650), 'gwei'); }
    catch (e) { return 650000000000n; }
  })();

  function withFee(overrides) {
    var o = Object.assign({}, overrides || {});
    o.gasPrice = GAS_PRICE;
    return o;
  }

  function contractWrite(address, abi) {
    return signerOf().then(function (signer) {
      var contract = new ethers.Contract(address, abi, signer);
      return new Proxy(contract, {
        get: function (target, prop) {
          var v = target[prop];
          if (typeof v !== 'function') return v;
          return function () {
            var args = Array.prototype.slice.call(arguments);
            var last = args[args.length - 1];
            if (last && typeof last === 'object' && last.constructor === Object) {
              args[args.length - 1] = withFee(last);
            } else {
              args.push(withFee({}));
            }
            return v.apply(target, args);
          };
        },
      });
    });
  }
  function giftsContractRead(address) {
    return new ethers.Contract(address, C.RoyaGifts.abi, W.readProvider());
  }

  function claimDigest(contract, giftId, recipient, nonce) {
    var q32 = function (v) { return ethers.zeroPadValue(ethers.toBeHex(v), 32); };
    var typeHash = ethers.keccak256(ethers.toUtf8Bytes('Claim(bytes32 giftId,address recipient,uint256 nonce)'));
    var structHash = ethers.keccak256(ethers.concat([typeHash, giftId, q32(recipient), q32(nonce)]));
    var domainTypeHash = ethers.keccak256(ethers.toUtf8Bytes('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'));
    var domainSeparator = ethers.keccak256(ethers.concat([
      domainTypeHash,
      ethers.keccak256(ethers.toUtf8Bytes('ZenithGifts')),
      ethers.keccak256(ethers.toUtf8Bytes('1')),
      q32(NET.chainId),
      q32(contract),
    ]));
    return ethers.keccak256(ethers.concat([ethers.toUtf8Bytes('\x19\x01'), domainSeparator, structHash]));
  }

  function approveIfNeeded(tokenAddress, spender, amount) {
    var erc = new ethers.Contract(tokenAddress, [
      'function allowance(address,address) view returns (uint256)',
    ], W.readProvider());
    return erc.allowance(W.state.address, spender).then(function (allowed) {
      if (allowed >= amount) return true;
      U.toast('Approve the token spend in your wallet first');
      return contractWrite(tokenAddress, ['function approve(address,uint256) returns (bool)'])
        .then(function (t) { return U.trackTxP('Approve token', t.approve(spender, amount)); })
        .then(function () { return true; });
    });
  }

  function needWallet() {
    if (W.state.address) return null;
    return el('div', { class: 'setup-banner' }, [
      el('strong', null, ['Connect your wallet']),
      el('span', null, ['to continue. Your keys never leave your wallet']),
    ]);
  }
  function wrongChain() {
    return !!W.state.address && Number(W.state.chainId) !== NET.chainId;
  }
  function chainWarning() {
    if (!wrongChain()) return null;
    return el('div', { class: 'notice error', role: 'alert' }, [
      el('strong', null, ['Wrong network']),
      el('span', null, ['Switch your wallet to Zenith EVM Testnet (Chain ID ' + NET.chainId + ')']),
    ]);
  }

  /* A wallet on the admin blocklist may not swap or create tokens here. The
     check runs before anything is signed, so a blocked wallet never reaches
     its wallet prompt. Tokens the wallet created earlier are left alone. */
  function blockedWallet() {
    return !!(W.state.address && window.BLOCKLIST && window.BLOCKLIST.isBlocked(W.state.address));
  }
  function blockedAction() {
    if (!blockedWallet()) return false;
    U.toast(window.BLOCKLIST.MESSAGE, 'err');
    return true;
  }
  function blockedRestrictionNotice() {
    if (!blockedWallet()) return null;
    return el('div', { class: 'notice error', role: 'alert', 'data-testid': 'blocked-notice' }, [
      el('strong', null, ['Restricted wallet']),
      el('span', null, [' ' + window.BLOCKLIST.MESSAGE]),
    ]);
  }

  function renderDashboard() {
    var page = el('div', { class: 'stack' });
    var st = W.state;

    var hero = el('section', { class: 'hero' }, [
      el('div', { class: 'hero-inner' }, [
        el('div', { class: 'hero-copy' }, [
          el('span', { class: 'hero-kicker' }, ['Zenith EVM on Canton Network']),
          el('h1', null, ['Testnet console for the EVM layer settling on Canton']),
          el('p', null, ['Swap ZTH, CC and community tokens, send gifts, claim funds, create and burn your own token. All transactions finalize in seconds with no reorgs']),
          el('div', { class: 'hero-actions' }, [
            st.address
              ? el('span', { class: 'btn ghost', title: st.address }, [U.shortAddr(st.address) + ' connected'])
              : el('button', { class: 'btn primary', type: 'button', 'data-testid': 'button-connect-hero' }, ['Connect wallet']),
          ]),
        ]),
        el('div', {
          class: 'hero-motion',
          'data-testid': 'hero-motion',
          role: 'img',
          'aria-label': 'The Zenith and Canton marks joined by a light link, with small blocks travelling between them',
        }, [
          el('div', { class: 'hero-motion-fallback', 'aria-hidden': 'true' }, [
            el('span', { class: 'hm-logo hm-zenith' }),
            el('span', { class: 'hm-link' }),
            el('span', { class: 'hm-logo hm-canton' }),
          ]),
        ]),
      ]),
    ]);
    page.appendChild(hero);
    if (!st.address) {
      hero.querySelector('[data-testid="button-connect-hero"]').addEventListener('click', function () {
        document.getElementById('connect-btn').click();
      });
    }

    page.appendChild(el('a', {
      class: 'market-banner',
      href: 'https://zenithnftmarket.assistant-7dd.workers.dev/',
      target: '_blank',
      rel: 'noopener',
      'data-testid': 'link-nft-market'
    }, [
      el('span', { class: 'market-banner-glow' }),
      el('span', { class: 'market-banner-title' }, ['NFT Market on Zenith Network']),
      el('span', { class: 'market-banner-hint' }, ['Open the NFT market ↗'])
    ]));

    var zthVal = el('span', { class: 'stat-value' }, ['…']);
    var wccVal = el('span', { class: 'stat-value' }, ['…']);
    var addrVal = el('span', { class: 'stat-value small', 'data-testid': 'text-address' }, [st.address || 'Not connected']);
    var netVal = el('span', { class: 'stat-value small' }, [st.address ? (Number(st.chainId) === NET.chainId ? NET.name : 'Chain ' + st.chainId) : '…']);

    page.appendChild(el('section', { class: 'card' }, [
      el('div', { class: 'card-head' }, [
        el('h2', { class: 'card-title' }, ['Wallet']),
        st.address ? el('button', { class: 'btn ghost small', type: 'button', onclick: function () { W.disconnect(); } }, ['Disconnect']) : null,
      ]),
      el('div', { class: 'stat-grid' }, [
        el('div', null, [el('div', { class: 'stat-label' }, ['Address']), addrVal]),
        el('div', null, [el('div', { class: 'stat-label' }, ['ZTH balance']), zthVal]),
        el('div', null, [el('div', { class: 'stat-label' }, ['CC balance']), wccVal]),
        el('div', null, [el('div', { class: 'stat-label' }, ['Network']), netVal]),
      ]),
    ]));

    function refreshBalances() {
      if (!st.address) return;
      W.getZthBalance(st.address).then(function (b) { zthVal.textContent = U.fmtUsdLike(b, 18) + ' ZTH'; }).catch(function () {});
      W.getWccBalance(st.address).then(function (b) { wccVal.textContent = U.fmtUsdLike(b, NET.tokens.WCC.decimals) + ' CC'; }).catch(function () {});
    }
    refreshBalances();

    page.appendChild(el('section', { class: 'qa-grid' }, [
      qaCard('#/swap', iconSwap(), 'Swap', 'Exchange ZTH, CC and community tokens at a fixed rate'),
      qaCard('#/gifts', iconGift(), 'Gift links', 'Send ZTH or CC through a shareable claim link'),
      qaCard('#/faucet', iconDroplet(), 'Faucet', 'Get ZTH from the official faucet; CC arrives via the Canton Gateway'),
      qaCard('#/contracts', iconLab(), 'Create token', 'Launch your own testnet token named after you, in a few clicks')
    ]));

    page.appendChild(el('section', { class: 'grid cols-3' }, [
      el('div', { class: 'card card-tight' }, [
        kv('Chain ID', String(NET.chainId)),
        kv('Native token', 'ZTH (18 dec)'),
        kv('Block time', '~2 s, on demand'),
      ]),
      el('div', { class: 'card card-tight' }, [
        kv('CC token', U.shortAddr(NET.tokens.WCC.address)),
        kv('Gateway token', '10 decimals'),
        kv('Explorer', el('a', { href: NET.explorerUrl, target: '_blank', rel: 'noopener' }, ['Open'])),
      ]),
      el('div', { class: 'card card-tight' }, [
        kv('Finality', 'Canton consensus'),
        kv('Reorgs', 'None (deterministic)'),
        kv('Docs', el('a', { href: NET.docsUrl, target: '_blank', rel: 'noopener' }, ['Open'])),
      ]),
    ]));

    var activityCard = el('section', { class: 'card' }, [
      el('div', { class: 'card-head' }, [
        el('h2', { class: 'card-title' }, ['Recent activity']),
        el('span', { class: 'stat-label' }, ['this session only']),
      ]),
      el('div', { id: 'activity-list' }),
    ]);
    page.appendChild(activityCard);

    function renderActivity() {
      if (!document.body.contains(activityCard)) return;
      var box = activityCard.querySelector('#activity-list');
      var list = U.loadActivity();
      box.innerHTML = '';
      if (!list.length) {
        box.innerHTML = '<div class="empty">No transactions yet from this browser</div>';
        return;
      }
      list.forEach(function (a) {
        box.appendChild(el('div', { class: 'activity-item' }, [
          el('div', null, [
            el('div', { class: 'title' }, [esc(a.label)]),
            el('div', { class: 'meta' }, [a.ts ? U.timeAgo(a.ts) : '']),
          ]),
          el('span', { class: 'spacer' }),
          U.stateBadgeEl(a.state),
          a.hash ? el('a', { href: U.explorerUrl('tx', a.hash), target: '_blank', rel: 'noopener' }, [U.shortAddr(a.hash)]) : null,
        ]));
      });
    }
    window.REFRESH_ACTIVITY = renderActivity;

    return { node: page, afterMount: renderActivity };
  }

  function qaCard(href, icon, title, desc) {
    return el('a', { class: 'qa', href: href }, [
      el('span', { class: 'qa-icon', html: icon }),
      el('span', { class: 'qa-title' }, [title]),
      el('span', { class: 'qa-desc' }, [desc]),
    ]);
  }
  function kv(k, v) {
    return el('div', { class: 'kv' }, [
      el('span', { class: 'k' }, [k]),
      el('span', { class: 'v' }, [v]),
    ]);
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
    'function pools(address) view returns (address)',
  ];

  function tokenColorClass(key) {
    var h = 0;
    for (var i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
    return 'tok-' + (h % 8);
  }

  function loadTokenList() {
    var base = [
      { key: 'ZTH', symbol: 'ZTH', name: 'Zenith token', address: null, native: true, decimals: 18, pool: null, reserveZth: null, reserveTok: null },
      { key: 'WCC', symbol: 'CC', name: 'Canton Coin', address: NET.tokens.WCC.address, native: false, decimals: NET.tokens.WCC.decimals, pool: null, supply: null, creator: null, createdTs: null, reserveZth: null, reserveTok: null },
    ];
    var out = base.slice();
    if (!ADDR.factory) return Promise.resolve(window.ADMIN ? window.ADMIN.filterHidden(out) : out);

    var factories = [ADDR.factory].concat(ADDR.legacyFactories || []);

    function loadFromFactory(address) {
      var factory = new ethers.Contract(address, FACTORY_READ_ABI, W.readProvider());
      return factory.tokenCount().then(function (n) {
        n = Number(n);
        var idxs = [];
        for (var i = n - 1; i >= 0 && idxs.length < 200; i--) idxs.push(i);
        if (!idxs.length) return [];
        return Promise.all([
          Promise.all(idxs.map(function (i) { return factory.tokenAt(i); })),
          window.ADMIN ? window.ADMIN.olderCreatorTokens(factory, n - idxs.length) : [],
        ]).then(function (lists) {
          return Promise.all(lists[0].concat(lists[1]).map(function (info) {
            var t = {
              key: String(info.token).toLowerCase(),
              symbol: null,
              name: null,
              address: info.token,
              native: false,
              decimals: 18,
              pool: (info.pool && info.pool !== ethers.ZeroAddress) ? info.pool : null,
              supply: info.supply,
              creator: info.creator,
              createdTs: Number(info.createdTs),
              reserveZth: null,
              reserveTok: null,
            };
            out.push(t);
            var erc = new ethers.Contract(t.address, ERC20_META_ABI, W.readProvider());
            return erc.symbol().then(function (s) { t.symbol = s; }, function () {}).then(function () {
              return erc.name().then(function (nm) { t.name = nm; }, function () {});
            }).then(function () {
              var al = ALIASES[t.key];
              if (al) { t.name = al.name; t.symbol = al.symbol; }
              return t;
            });
          }));
        });
      }).catch(function () { return []; });
    }

    var customPromise = factories.reduce(function (chain, address) {
      return chain.then(function () { return loadFromFactory(address); });
    }, Promise.resolve());

    return customPromise.then(function () {
      return factories.reduce(function (chain, address) {
        return chain.then(function (found) {
          if (found) return found;
          var factory = new ethers.Contract(address, FACTORY_READ_ABI, W.readProvider());
          return factory.pools(NET.tokens.WCC.address).then(function (p) {
            return p && p !== ethers.ZeroAddress ? p : null;
          }).catch(function () { return null; });
        });
      }, Promise.resolve(null)).then(function (p) {
        if (p) out[1].pool = p;
        return window.ADMIN ? window.ADMIN.filterHidden(out) : out;
      });
    });
  }

  var SWAP_ERR_IFACE = null;

  function swapErrorName(err) {
    try {
      if (!SWAP_ERR_IFACE) SWAP_ERR_IFACE = new ethers.Interface(C.RoyaSwap.abi);
      var data = err && (err.data || (err.info && err.info.error && err.info.error.data) || (err.error && err.error.data));
      var parsed = SWAP_ERR_IFACE.parseError(data);
      if (parsed) return parsed.name === 'Error' ? parsed.args[0] : parsed.name;
    } catch (e) { }
    try {
      var raw = err && (err.data || (err.info && err.info.error && err.info.error.data) || (err.error && err.error.data));
      if (typeof raw === 'string' && raw.slice(0, 10) === '0x08c379a0') {
        return ethers.AbiCoder.defaultAbiCoder().decode(['string'], '0x' + raw.slice(10))[0];
      }
    } catch (e) { }
    return null;
  }

  function swapErrorMessage(name) {
    if (name === 'RateNotSet' || name === 'No rate set') return 'This token has no swap rate yet, it cannot be exchanged right now';
    if (name === 'NotEnoughInventory' || name === 'Insufficient ZTH liquidity in contract') return 'The exchange does not hold enough tokens for this trade right now';
    if (name === 'ZeroOutput') return 'The amount is too small to exchange';
    return null;
  }

  function fmtFull(wei, decimals) {
    var s = ethers.formatUnits(wei, decimals);
    if (s.indexOf('.') > -1) s = s.replace(/0+$/, '').replace(/\.$/, '');
    return s;
  }

  var BALANCES_ERC_ABI = [
    'function balanceOf(address) view returns (uint256)',
    'function symbol() view returns (string)',
    'function decimals() view returns (uint8)',
  ];

  function renderWalletBalances(getTokens) {
    var TRANSFER_TOPIC = ethers.id('Transfer(address,address,uint256)');
    var list = el('div', { class: 'stack' });
    var card = el('section', { class: 'card' }, [
      el('div', { class: 'card-head' }, [
        el('h2', { class: 'card-title' }, ['Live wallet balances']),
        el('span', { class: 'badge neutral' }, ['live']),
      ]),
      el('p', { class: 'card-desc' }, ['Live balances of every token in the connected wallet, read straight from the blockchain']),
      list,
    ]);

    var meta = {};
    var discovered = {};
    var scannedTo = 0;
    var timer = null;

    function refreshKnown() {
      (typeof getTokens === 'function' ? getTokens() : []).forEach(function (t) {
        if (t && t.address) discovered[String(t.address).toLowerCase()] = t.address;
      });
    }

    function scanNewLogs() {
      var st = W.state;
      if (!st.address) return Promise.resolve();
      var provider = W.readProvider();
      return provider.getBlockNumber().then(function (latest) {
        if (latest <= scannedTo) return;
        var from = scannedTo === 0 ? 0 : scannedTo + 1;
        var ranges = [];
        for (var to = latest; to >= from; to -= 90000) {
          var f = Math.max(from, to - 89999);
          ranges.push({ from: f, to: to });
        }
        ranges.reverse();
        function scanRange(i) {
          if (i >= ranges.length) return;
          var r = ranges[i];
          provider.getLogs({
            fromBlock: r.from, toBlock: r.to,
            topics: [TRANSFER_TOPIC, null, ethers.zeroPadValue(st.address, 32)],
          }).then(function (logs) {
            logs.forEach(function (l) { discovered[String(l.address).toLowerCase()] = l.address; });
            scannedTo = r.to;
            scanRange(i + 1);
          }).catch(function () { });
        }
        scanRange(0);
      }).catch(function () { });
    }

    function tokenInfo(address) {
      var key = String(address).toLowerCase();
      if (meta[key]) return Promise.resolve(meta[key]);
      var erc = new ethers.Contract(address, BALANCES_ERC_ABI, W.readProvider());
      var info = { symbol: null, decimals: 18, erc20: false };
      return erc.symbol().then(function (s) { info.symbol = s; }, function () { }).then(function () {
        return erc.decimals().then(function (d) { info.decimals = Number(d); info.erc20 = true; }, function () { });
      }).then(function () {
        meta[key] = info;
        return info;
      });
    }

    function balanceRow(symbol, name, balance, address) {
      return el('div', { class: 'activity-item' }, [
        el('span', { class: 'token-dot ' + tokenColorClass(address || symbol) }, [(symbol || 'T')[0]]),
        el('div', null, [
          el('div', { class: 'title' }, [symbol || 'Token']),
          el('div', { class: 'meta' }, [name || U.shortAddr(address)]),
        ]),
        el('span', { class: 'spacer' }),
        el('div', { style: 'text-align:right' }, [
          el('div', { class: 'stat-value' }, [balance]),
          address
            ? el('a', { class: 'meta mono', href: U.explorerUrl('address', address), target: '_blank', rel: 'noopener' }, [U.shortAddr(address)])
            : el('div', { class: 'meta' }, ['native']),
        ]),
      ]);
    }

    function draw() {
      var st = W.state;
      if (!st.address) {
        list.innerHTML = '';
        list.appendChild(el('div', { class: 'empty' }, ['Connect your wallet to see your live balances']));
        return;
      }
      list.innerHTML = '';
      list.appendChild(el('div', { class: 'empty' }, ['Reading balances from the blockchain']));
      var provider = W.readProvider();
      var rows = [provider.getBalance(st.address).then(function (b) {
        return balanceRow('ZTH', 'Zenith token', U.fmtUsdLike(b, 18), null);
      })];
      Object.keys(discovered).forEach(function (k) {
        var address = discovered[k];
        var gate = window.ADMIN ? window.ADMIN.isHidden(address) : Promise.resolve(false);
        rows.push(gate.then(function (hidden) {
          if (hidden) return null;
          return tokenInfo(address).then(function (info) {
            if (!info.erc20) return null;
            if (info.symbol === 'RLP') return null;
            var erc = new ethers.Contract(address, BALANCES_ERC_ABI, provider);
            return erc.balanceOf(st.address).then(function (bal) {
              if (bal === 0n) return null;
              return balanceRow(info.symbol, null, U.fmtUsdLike(bal, info.decimals), address);
            });
          });
        }).catch(function () { return null; }));
      });
      Promise.all(rows).then(function (els) {
        list.innerHTML = '';
        var shown = els.filter(Boolean);
        if (!shown.length) list.appendChild(el('div', { class: 'empty' }, ['This wallet holds no tokens yet']));
        shown.forEach(function (e) { list.appendChild(e); });
      });
    }

    function tick() {
      if (!card.isConnected) { if (timer) clearInterval(timer); return; }
      refreshKnown();
      scanNewLogs().then(draw);
    }
    setTimeout(tick, 0);
    timer = setInterval(tick, 15000);
    return card;
  }

  function renderSwap() {
    var page = el('div', { class: 'stack' });
    var st = W.state;

    page.appendChild(el('div', { class: 'page-head' }, [
      el('h1', { class: 'page-title' }, ['Swap']),
      el('p', { class: 'page-sub' }, ['Your custom tokens are automatically supported here']),
    ]));

    var blockedRestriction = blockedRestrictionNotice();
    if (blockedRestriction) page.appendChild(blockedRestriction);

    if (!ADDR.swap || !ethers.isAddress(ADDR.swap) || !ADDR.factory) {
      page.appendChild(el('div', { class: 'setup-banner' }, [
        el('strong', null, ['Setup required']),
        el('span', null, ['The exchange address is not configured yet; set it in js/config.js and redeploy the site']),
      ]));
      return { node: page };
    }

    var gate = needWallet();
    if (gate) page.appendChild(gate);
    var chainWarn = chainWarning();
    if (chainWarn) page.appendChild(chainWarn);

    var main = el('div', { class: 'stack' });
    page.appendChild(el('div', { class: 'layout' }, [main, window.SIDEBAR.create()]));

    var tokens = [];
    var byKey = {};
    var fromKey = 'ZTH';
    var toKey = 'WCC';
    var pickedDefault = false;

    var swapRead = new ethers.Contract(ADDR.swap, C.RoyaSwap.abi, W.readProvider());

    var amountInput = el('input', {
      class: 'input', type: 'number', min: '0', step: 'any', placeholder: '0.0',
      'aria-label': 'Amount to swap', 'data-testid': 'input-swap-amount',
    });
    var maxBtn = el('button', { class: 'btn ghost small', type: 'button' }, ['Max']);

    var fromSel = el('select', { class: 'select', 'aria-label': 'Token you pay' });
    var toSel = el('select', { class: 'select', 'aria-label': 'Token you receive' });

    var quoteRow = el('div', { class: 'swap-out' }, [
      el('span', { class: 'k hidden' }, ['You receive']),
      el('span', { class: 'v' }, ['…']),
    ]);
    var rateRow = row('Rate', '…');
    var priceRow = row('Price', '…');
    var swapBtn = el('button', { class: 'btn primary wide', type: 'button', 'data-testid': 'button-swap' }, ['Swap']);

    var limitWarn = el('p', { class: 'hint hidden', role: 'alert', style: 'margin-top:6px;color:var(--color-error, #e5484d)' }, ['Maximum is 0.0001 per CC and ZTH swap']);
    var PAIR_MAX = 10n ** 14n; // 0.0001 in 18 decimals
    function isCcZthPair() {
      var f = byKey[fromKey], t = byKey[toKey];
      if (!f || !t) return false;
      var cc = String(NET.tokens.WCC.address).toLowerCase();
      return (f.native && String(t.address || '').toLowerCase() === cc) || (t.native && String(f.address || '').toLowerCase() === cc);
    }
    function overPairLimit(amt) {
      if (!isCcZthPair() || !amt) return false;
      var f = byKey[fromKey];
      var d = BigInt((f && f.decimals) || 18);
      return amt * (10n ** 18n) > PAIR_MAX * (10n ** d);
    }

    var tokenChips = el('div', { class: 'stack' }, [
      el('div', { class: 'swap-box' }, [
        el('div', { class: 'swap-panel' }, [
          el('div', { class: 'swap-panel-top' }, [el('span', { class: 'stat-label' }, ['You pay']), maxBtn]),
          el('div', { class: 'swap-panel-main' }, [amountInput, fromSel]),
        ]),
        el('div', { class: 'swap-arrow' }, [
          el('button', { type: 'button', 'aria-label': 'Flip direction', html: iconUpDown() }),
        ]),
        el('div', { class: 'swap-panel' }, [
          el('div', { class: 'swap-panel-top' }, [el('span', { class: 'stat-label' }, ['You receive'])]),
          el('div', { class: 'swap-panel-main' }, [quoteRow, toSel]),
        ]),
      ]),
      el('div', { class: 'swap-meta' }, [rateRow, priceRow]),
      el('div', { style: 'margin-top:16px' }, [swapBtn]),
      el('p', { class: 'hint', style: 'margin-top:10px' }, [
        'Every trade is a direct exchange at the fixed standard rate of the token, with no price impact',
      ]),
      el('p', { class: 'hint', style: 'margin-top:6px' }, [
        'CC and ZTH swaps are limited to 0.0001 per transaction',
      ]),
      limitWarn,
    ]);
    main.appendChild(el('section', { class: 'card' }, [
      el('div', { class: 'card-head' }, [el('h2', { class: 'card-title' }, ['Trade']), el('span', { class: 'badge neutral' }, ['fixed rate'])]),
      tokenChips,
    ]));

    function row(k, v) {
      return el('div', { class: 'row' }, [el('span', { class: 'k' }, [k]), el('span', { class: 'v' }, [v])]);
    }
    function fromTokenLabel() { return (byKey[fromKey] && byKey[fromKey].symbol) || fromKey; }
    function toTokenLabel() { return (byKey[toKey] && byKey[toKey].symbol) || toKey; }

    function rebuildSelects() {
      [fromSel, toSel].forEach(function (sel) {
        sel.innerHTML = '';
        tokens.forEach(function (t) {
          var label = t.symbol ? t.symbol : U.shortAddr(t.address);
          sel.appendChild(el('option', { value: t.key }, [label]));
        });
      });
      fromSel.value = fromKey;
      toSel.value = toKey;
    }

    function setPair(fk, tk) {
      if (fk === tk) return;
      fromKey = fk; toKey = tk;
      rebuildSelects();
      updateQuote();
    }

    fromSel.addEventListener('change', function () {
      var fk = fromSel.value;
      setPair(fk, fk === toKey ? fromKey : toKey);
    });
    toSel.addEventListener('change', function () {
      var tk = toSel.value;
      setPair(tk === fromKey ? toKey : fromKey, tk);
    });

    tokenChips.querySelector('.swap-arrow button').addEventListener('click', function () {
      setPair(toKey, fromKey);
    });

    maxBtn.addEventListener('click', function () {
      if (!st.address) return U.toast('Connect your wallet first', 'err');
      var f = byKey[fromKey];
      if (!f) return;
      if (f.native) {
        W.getZthBalance(st.address).then(function (b) {
          var gasReserve = ethers.parseEther('0.01');
          amountInput.value = b > gasReserve ? ethers.formatUnits(b - gasReserve, 18) : '0';
          updateQuote();
        });
      } else {
        var erc = new ethers.Contract(f.address, ERC20_META_ABI, W.readProvider());
        erc.balanceOf(st.address).then(function (b) {
          amountInput.value = ethers.formatUnits(b, f.decimals || 18);
          updateQuote();
        });
      }
    });

    amountInput.addEventListener('input', updateQuote);

    function quoteFor(amt) {
      var f = byKey[fromKey], t = byKey[toKey];
      if (!f || !t || fromKey === toKey || amt <= 0n) return null;
      if (f.native) {
        if (!t.rate || t.rate === 0n) return null;
        return { out: (amt * t.rate) / (10n ** 18n) };
      }
      if (t.native) {
        if (!f.rate || f.rate === 0n) return null;
        return { out: (amt * (10n ** 18n)) / f.rate };
      }
      if (!f.rate || f.rate === 0n || !t.rate || t.rate === 0n) return null;
      return { out: (amt * t.rate) / f.rate };
    }

    function quoteDecimals() {
      var f = byKey[fromKey], t = byKey[toKey];
      return { fd: (f && f.decimals) || 18, td: (t && t.decimals) || 18 };
    }

    function updateQuote() {
      var dq = quoteDecimals();
      var amt = parseUnitsSafe(amountInput.value || '0', dq.fd);
      var clamped = false;
      if (overPairLimit(amt)) {
        amountInput.value = '0.0001';
        amt = parseUnitsSafe('0.0001', dq.fd);
        clamped = true;
      }
      limitWarn.classList.toggle('hidden', !clamped);
      var q = quoteFor(amt);
      if (!q) {
        quoteRow.querySelector('.v').textContent = '…';
        rateRow.querySelector('.v').textContent = '…';
        priceRow.querySelector('.v').textContent = '…';
        if (byKey[fromKey] && byKey[toKey] && fromKey !== toKey && amt > 0n) {
          quoteRow.querySelector('.v').textContent = 'no rate set';
        }
        return;
      }
      quoteRow.querySelector('.v').textContent = U.fmtUsdLike(q.out, dq.td);
      if (amt > 0n) {
        var rate = (q.out * (10n ** BigInt(dq.fd))) / amt;
        rateRow.querySelector('.v').textContent = '1 ' + fromTokenLabel() + ' ≈ ' + fmtFull(rate, dq.td) + ' ' + toTokenLabel();
      }
      var priced = toKey !== 'ZTH' ? byKey[toKey] : (fromKey !== 'ZTH' ? byKey[fromKey] : null);
      if (priced && priced.rate && priced.rate > 0n) {
        var price = ((10n ** BigInt(priced.decimals || 18)) * (10n ** 18n)) / priced.rate;
        priceRow.querySelector('.k').textContent = (priced.symbol || 'Token') + ' price';
        priceRow.querySelector('.v').textContent = fmtFull(price, 18) + ' ZTH';
      } else {
        priceRow.querySelector('.v').textContent = '—';
      }
    }

    function loadRates(list) {
      return Promise.all(list.map(function (t) {
        if (t.native) return Promise.resolve();
        return swapRead.rateOf(t.address).then(function (r) {
          t.rate = window.ADMIN ? window.ADMIN.visibleSwapRate(t, r) : BigInt(r);
        }).catch(function () { t.rate = 0n; });
      })).then(function () { return list; });
    }

    swapBtn.addEventListener('click', function () {
      if (blockedAction()) return;
      if (!st.address) return U.toast('Connect your wallet first', 'err');
      if (wrongChain()) return U.toast('Switch to Zenith EVM Testnet first', 'err');
      var dq = quoteDecimals();
      var amt = parseUnitsSafe(amountInput.value || '', dq.fd);
      if (!amt || amt <= 0n) return U.toast('Enter an amount to swap', 'err');
      var f = byKey[fromKey], t = byKey[toKey];
      if (!f || !t || fromKey === toKey) return U.toast('Pick two different tokens', 'err');
      if (overPairLimit(amt)) return U.toast('Maximum is 0.0001 per CC and ZTH swap', 'err');
      var q = quoteFor(amt);
      if (!q) return U.toast('This pair cannot be exchanged yet, the token has no swap rate', 'err');
      swapBtn.disabled = true;
      var p;
      if (f.native) {
        p = contractWrite(ADDR.swap, C.RoyaSwap.abi).then(function (c) {
          return c.swapExactZthForToken(t.address, q.out, { value: amt });
        });
      } else if (t.native) {
        p = approveIfNeeded(f.address, ADDR.swap, amt).then(function () {
          return contractWrite(ADDR.swap, C.RoyaSwap.abi).then(function (c) {
            return c.swapExactTokenForZth(f.address, amt, q.out);
          });
        });
      } else {
        p = approveIfNeeded(f.address, ADDR.swap, amt).then(function () {
          return contractWrite(ADDR.swap, C.RoyaSwap.abi).then(function (c) {
            return c.swapTokenForToken(f.address, t.address, amt, q.out);
          });
        });
      }
      U.trackTxP('Swap ' + fromTokenLabel() + ' to ' + toTokenLabel(), p).then(function () {
        refreshAll();
      }, function (err) {
        var name = swapErrorName(err);
        var msg = name ? swapErrorMessage(name) : null;
        if (msg) U.toast(msg, 'err');
      }).finally(function () { swapBtn.disabled = false; });
    });

    function refreshAll() {
      loadTokenList().then(function (list) {
        tokens = list;
        byKey = {};
        tokens.forEach(function (t) { byKey[t.key] = t; });
        if (!byKey[fromKey]) fromKey = 'ZTH';
        if (!byKey[toKey] || toKey === fromKey) toKey = fromKey === 'WCC' ? 'ZTH' : 'WCC';
        rebuildSelects();
        return loadRates(tokens);
      }).then(function () {
        if (!pickedDefault) {
          pickedDefault = true;
          var first = tokens.filter(function (t) { return !t.native && t.rate && t.rate > 0n; })[0];
          if (first && !(byKey[toKey] && byKey[toKey].rate && byKey[toKey].rate > 0n)) toKey = first.key;
          rebuildSelects();
        }
        updateQuote();
      });
    }
    refreshAll();

    page.appendChild(renderWalletBalances(function () { return tokens; }));

    return { node: page, refresh: refreshAll };
  }

  var LEGACY_REDEEM_ABI = ['function redeem(bytes32 giftId, address recipient, uint64 nonce, bytes signature)'];
  var ACCEPT_TYPES = {
    AcceptGift: [
      { name: 'giftId', type: 'bytes32' },
      { name: 'recipient', type: 'address' },
      { name: 'nonce', type: 'uint256' },
      { name: 'deadline', type: 'uint256' },
    ],
  };
  var GIFT_ERRORS = {
    GiftNotActive: 'This gift was already claimed or cancelled',
    GiftExpired: 'This gift link has expired',
    GiftNotFound: 'This gift does not exist, check the link',
    BadSignature: 'The claim key in this link is not valid',
    BadRecipientSignature: 'Your wallet signature is not valid, sign again',
    SignatureExpired: 'Your signature expired, press the claim button again',
    BadNonce: 'This link is out of date and can no longer be used',
    ClaimLimitExceeded: 'Claim limit reached for this wallet, try again later',
    TransferFailed: 'The transfer could not be completed',
    ZeroRecipient: 'No receiving wallet was provided',
  };

  function relayProvider() {
    // Same node limit as the public reader: no request batching, the node
    // refuses batches larger than 20 calls.
    return new ethers.JsonRpcProvider(NET.rpcUrl, undefined, { staticNetwork: true, batchMaxCount: 1 });
  }

  function giftErrorMessage(err) {
    if (!err) return 'The claim failed, try again';
    if (err.userMessage) return err.userMessage;
    if (err.code === 'ACTION_REJECTED' || err.code === 4001 || (err.info && err.info.error && err.info.error.code === 4001)) {
      return 'You declined the signature request in your wallet';
    }
    var name = err.revert && err.revert.name;
    if (!name) {
      var data = err.data || (err.info && err.info.error && err.info.error.data) || (err.error && err.error.data);
      try { name = new ethers.Interface(C.RoyaGifts.abi).parseError(data).name; } catch (e) { }
    }
    if (name && GIFT_ERRORS[name]) return GIFT_ERRORS[name];
    if (err.code === 'INSUFFICIENT_FUNDS') return 'Not enough ZTH to pay the network fee, ask the sender for a new gift link';
    var raw = String(err.shortMessage || err.message || err);
    if (/network|timeout|fetch/i.test(raw)) return 'The network did not respond, check your connection and try again';
    return 'The claim failed: ' + raw.slice(0, 140);
  }

  function goToClaim(contract, id, key) {
    var hash = '#/claim?c=' + contract + '&id=' + id + '&k=' + key;
    window.scrollTo(0, 0);
    if (location.hash === hash) render();
    else location.hash = hash;
  }

  function giftLinkOf(contract, id, key) {
    return location.origin + location.pathname + '#/claim?c=' + contract + '&id=' + id + '&k=' + key;
  }

  function giftActions(contract, id, key, link, compact) {
    return el('div', { class: 'link-row', style: compact ? 'margin-top:0' : '' }, [
      el('button', { class: 'btn primary small', type: 'button', 'data-testid': 'button-copy-link', onclick: function () { copyText(link); } }, ['Copy link']),
      el('button', { class: 'btn secondary small', type: 'button', 'data-testid': 'button-open-claim', onclick: function () { goToClaim(contract, id, key); } }, ['Claim Gift']),
    ]);
  }

  function renderGifts() {
    var page = el('div', { class: 'stack narrow' });
    var st = W.state;
    var GAS_BUDGET = parseUnitsSafe(window.ZENITH.GIFT_GAS.budgetZth);
    var budgetLabel = window.ZENITH.GIFT_GAS.budgetZth + ' ZTH';

    page.appendChild(el('div', { class: 'page-head' }, [
      el('h1', { class: 'page-title' }, ['Gift links']),
      el('p', { class: 'page-sub' }, ['Send ZTH or CC through a link; the recipient claims it with their own wallet']),
    ]));
    if (!ADDR.gifts) {
      page.appendChild(el('div', { class: 'setup-banner' }, [
        el('strong', null, ['Setup required']),
        el('span', null, [' The ZenithGifts contract is not configured yet; set its address in js/config.js and redeploy the site']),
      ]));
      return { node: page };
    }

    var gate = needWallet();
    if (gate) page.appendChild(gate);
    var chainWarn = chainWarning();
    if (chainWarn) page.appendChild(chainWarn);

    var giftId = ethers.hexlify(ethers.randomBytes(32));
    var capKey = ethers.Wallet.createRandom();

    var amountInput = el('input', { class: 'input', type: 'number', min: '0', step: 'any', placeholder: '0.0', 'data-testid': 'input-gift-amount' });
    var tokenSel = el('select', { class: 'select', 'aria-label': 'Gift token' }, [
      el('option', { value: 'ZTH' }, ['ZTH (native)']),
      el('option', { value: 'WCC' }, ['CC (Canton Coin)']),
    ]);
    var expirySel = el('select', { class: 'select', 'aria-label': 'Expiry' }, [
      el('option', { value: '86400' }, ['Expires in 1 day']),
      el('option', { value: '604800' }, ['Expires in 7 days']),
      el('option', { value: '0', selected: '' }, ['Never expires']),
    ]);
    var totalHint = el('p', { class: 'hint', style: 'margin-top:12px', 'data-testid': 'gift-total' });
    function updateAmountWarn() {
      var amt = parseUnitsSafe(amountInput.value || '', 18);
      var isZth = tokenSel.value === 'ZTH';
      totalHint.textContent = isZth && amt && amt > 0n
        ? 'You pay ' + U.fmtUsdLike(amt + GAS_BUDGET, 18) + ' ZTH: the gift plus ' + budgetLabel + ' that covers the recipient network fee'
        : 'The recipient pays no network fee, you add a ' + budgetLabel + ' gas budget to the gift';
    }
    amountInput.addEventListener('input', updateAmountWarn);
    tokenSel.addEventListener('change', updateAmountWarn);
    updateAmountWarn();
    var createBtn = el('button', { class: 'btn primary wide', type: 'button', 'data-testid': 'button-create-gift' }, ['Create gift']);
    var createError = el('div', { class: 'notice error hidden', role: 'alert', style: 'margin-top:12px', 'data-testid': 'create-error' });
    var resultBox = el('div', { class: 'stack hidden' });

    function showCreateError(msg) {
      createError.textContent = msg || '';
      createError.classList.toggle('hidden', !msg);
    }

    page.appendChild(el('section', { class: 'card' }, [
      el('div', { class: 'card-head' }, [
        el('h2', { class: 'card-title' }, ['Create a gift']),
        el('span', { class: 'badge neutral' }, ['Signed claims']),
      ]),
      el('p', { class: 'card-desc' }, [
        'A fresh capability key is generated in your browser and travels only inside the link fragment, so it never reaches any server. Anyone holding the link can redeem the gift, so share it only with the intended recipient. The recipient needs no ZTH: they only sign a message and the network fee is paid from the gas budget you add to the gift',
      ]),
      el('div', { class: 'grid cols-2' }, [
        el('div', { class: 'field' }, [el('label', null, ['Amount']), amountInput]),
        el('div', { class: 'field' }, [el('label', null, ['Token']), tokenSel]),
      ]),
      el('div', { class: 'field', style: 'margin-top:16px' }, [el('label', null, ['Validity']), expirySel]),
      totalHint,
      el('div', { style: 'margin-top:16px' }, [createBtn, createError, resultBox]),
    ]));

    var myGiftsCard = el('section', { class: 'card' }, [
      el('div', { class: 'card-head' }, [
        el('h2', { class: 'card-title' }, ['Gifts created in this session']),
        el('span', { class: 'stat-label' }, ['status only; keys are never stored']),
      ]),
      el('div', { id: 'my-gifts-list' }),
    ]);
    page.appendChild(myGiftsCard);

    var linksCard = el('section', { class: 'card' }, [
      el('div', { class: 'card-head' }, [
        el('h2', { class: 'card-title' }, ['Claim links (this session)']),
        el('span', { class: 'stat-label' }, ['recoverable until you leave the site']),
      ]),
      el('div', { id: 'pending-links-list' }),
    ]);
    page.appendChild(linksCard);

    function renderPendingLinks() {
      var box = linksCard.querySelector('#pending-links-list');
      box.innerHTML = '';
      var ids = Object.keys(PENDING_GIFTS);
      if (!ids.length) { box.innerHTML = '<div class="empty">No claim links in this session yet</div>'; return; }
      ids.forEach(function (gid) {
        var rec = PENDING_GIFTS[gid];
        var badge = el('span', { class: 'badge ' + (rec.state === 'confirmed' ? 'ok' : rec.state === 'unknown' ? 'unknown' : 'neutral') },
          [rec.state === 'confirmed' ? 'Confirmed' : rec.state === 'unknown' ? 'Outcome unknown' : 'Pending…']);
        var link = giftLinkOf(rec.contract, gid, rec.key);
        box.appendChild(el('div', { class: 'activity-item' }, [
          el('div', null, [
            el('div', { class: 'title' }, [esc(rec.label)]),
            el('div', { class: 'meta mono' }, [esc(gid.slice(0, 18)) + '…']),
          ]),
          el('span', { class: 'spacer' }),
          badge,
          rec.state === 'pending' ? null : giftActions(rec.contract, gid, rec.key, link, true),
        ]));
      });
    }
    PENDING_GIFTS_VIEW = { host: linksCard, render: renderPendingLinks };
    renderPendingLinks();

    function renderMyGifts() {
      var box = myGiftsCard.querySelector('#my-gifts-list');
      var list = [];
      try { list = JSON.parse(U.lsGet('zenith-console.gifts.v1')) || []; } catch (e) {}
      box.innerHTML = '';
      if (!list.length) { box.innerHTML = '<div class="empty">No gifts created from this browser yet</div>'; return; }
      list.forEach(function (g) {
        var statusEl = el('span', { class: 'badge neutral' }, ['…']);
        box.appendChild(el('div', { class: 'activity-item' }, [
          el('div', null, [
            el('div', { class: 'title' }, [esc(g.label)]),
            el('div', { class: 'meta mono' }, [esc(g.id.slice(0, 18)) + '…']),
          ]),
          el('span', { class: 'spacer' }),
          statusEl,
        ]));
        (function (se, rec) {
          giftsContractRead(rec.contract).getGift(rec.id).then(function (g2) {
            var s = Number(g2.status);
            se.className = 'badge ' + (s === 1 ? 'ok' : s === 2 ? 'neutral' : 'unknown');
            se.textContent = s === 1 ? 'Active' : s === 2 ? 'Redeemed' : s === 3 ? 'Cancelled' : 'Unknown';
          }).catch(function () { se.textContent = 'n/a'; });
        })(statusEl, g);
      });
    }
    renderMyGifts();

    createBtn.addEventListener('click', function () {
      showCreateError('');
      if (!st.address) return U.toast('Connect your wallet first', 'err');
      if (wrongChain()) return U.toast('Switch to Zenith EVM Testnet first', 'err');
      var expires = Number(expirySel.value) ? Math.floor(Date.now() / 1000) + Number(expirySel.value) : 0;
      var isZth = tokenSel.value === 'ZTH';
      var amt = parseUnitsSafe(amountInput.value || '', isZth ? 18 : NET.tokens.WCC.decimals);
      if (!amt || amt <= 0n) return showCreateError('Enter a gift amount greater than zero');
      var thisId = giftId;
      var thisKey = capKey;
      var contractAtStart = ADDR.gifts;
      var tokenLabelAtStart = tokenSel.value === 'WCC' ? 'CC' : tokenSel.value;
      var amountLabelAtStart = U.fmtUsdLike(amt, isZth ? 18 : NET.tokens.WCC.decimals) + ' ' + tokenLabelAtStart;
      var needed = isZth ? amt + GAS_BUDGET : GAS_BUDGET;

      createBtn.disabled = true;
      W.getZthBalance(st.address).then(function (bal) {
        if (bal < needed) {
          var e = new Error('balance');
          e.userMessage = 'Not enough ZTH: this gift needs ' + U.fmtUsdLike(needed, 18) + ' ZTH (' + (isZth ? 'the gift plus ' : '') + budgetLabel + ' gas budget) and a little more for the network fee, you have ' + U.fmtUsdLike(bal, 18) + ' ZTH';
          throw e;
        }
        PENDING_GIFTS[thisId] = { contract: contractAtStart, key: thisKey.privateKey, label: amountLabelAtStart, state: 'pending', ts: Date.now() };
        notifyGiftsChanged();

        var txPromise = isZth
          ? contractWrite(contractAtStart, C.RoyaGifts.abi).then(function (g) {
              return g.createSponsoredGift(thisId, thisKey.address, expires, amt, { value: amt + GAS_BUDGET });
            })
          : approveIfNeeded(NET.tokens.WCC.address, contractAtStart, amt).then(function () {
              return contractWrite(contractAtStart, C.RoyaGifts.abi).then(function (g) {
                return g.createSponsoredTokenGift(thisId, NET.tokens.WCC.address, amt, thisKey.address, expires, { value: GAS_BUDGET });
              });
            });
        return U.trackTxP('Create gift', txPromise).then(function () {
          PENDING_GIFTS[thisId].state = 'confirmed';
          notifyGiftsChanged();
          var link = giftLinkOf(contractAtStart, thisId, thisKey.privateKey);
          resultBox.classList.remove('hidden');
          resultBox.innerHTML = '';
          resultBox.appendChild(el('div', { class: 'notice ok' }, [
            el('strong', null, ['Gift created and finalized on Canton']),
            el('span', null, [' Send this claim link to the recipient. Until you close this site it also stays recoverable in the claim links list below']),
          ]));
          resultBox.appendChild(el('div', { class: 'gift-link-box', 'data-testid': 'gift-link' }, [link]));
          resultBox.appendChild(giftActions(contractAtStart, thisId, thisKey.privateKey, link));
          resultBox.appendChild(el('p', { class: 'hint' }, [
            'The capability key lives in the URL fragment (after the # sign), so it never reaches servers, analytics or referrers. Save the link now. Nothing is stored on any server',
          ]));
          var list = [];
          try { list = JSON.parse(U.lsGet('zenith-console.gifts.v1')) || []; } catch (e) {}
          list.unshift({ id: thisId, contract: contractAtStart, label: amountLabelAtStart, ts: Date.now() });
          U.lsSet('zenith-console.gifts.v1', JSON.stringify(list.slice(0, 50)));
          renderMyGifts();
          giftId = ethers.hexlify(ethers.randomBytes(32));
          capKey = ethers.Wallet.createRandom();
        });
      }).catch(function (err) {
        if (err && err.userMessage) showCreateError(err.userMessage);
        else if (err && err.unknownOutcome && PENDING_GIFTS[thisId]) PENDING_GIFTS[thisId].state = 'unknown';
        else {
          delete PENDING_GIFTS[thisId];
          showCreateError(giftErrorMessage(err));
        }
        notifyGiftsChanged();
      }).finally(function () {
        createBtn.disabled = false;
      });
    });

    return { node: page };
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { U.toast('Link copied'); })
        .catch(function () { legacyCopy(text); });
    } else legacyCopy(text);
  }
  function legacyCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); U.toast('Link copied'); } catch (e) { U.toast('Copy failed, select the text manually', 'err'); }
    ta.remove();
  }

  function renderClaim(query) {
    var page = el('div', { class: 'stack narrow' });

    page.appendChild(el('div', { class: 'page-head' }, [
      el('h1', { class: 'page-title' }, ['Claim a gift']),
      el('p', { class: 'page-sub' }, ['Redeem a Zenith gift link']),
    ]));
    var cAddr = query.get('c') || ADDR.gifts;
    var giftId = query.get('id');
    var capKeyHex = query.get('k');

    if (!giftId || !capKeyHex) {
      page.appendChild(el('section', { class: 'card claim-hero' }, [
        el('div', { class: 'qa-icon', style: 'margin:8px auto', html: iconGift() }),
        el('h2', { class: 'card-title' }, ['No gift link provided']),
        el('p', { class: 'card-desc', style: 'margin:8px auto 0' }, ['Open the claim link that was shared with you, or create a new gift from the Gifts page']),
        el('a', { class: 'btn primary', href: '#/gifts' }, ['Create a gift']),
      ]));
      return { node: page };
    }

    function errorNotice(title, text) {
      return el('div', { class: 'notice error', role: 'alert', 'data-testid': 'claim-error', style: 'text-align:left' }, [
        el('strong', null, [title]),
        el('span', null, [' ' + text]),
      ]);
    }

    if (!cAddr) {
      page.appendChild(el('div', { class: 'setup-banner' }, [
        el('strong', null, ['Contract not configured']),
        el('span', null, [' This link does not name a gifts contract and none is configured; set the ZenithGifts address in js/config.js']),
      ]));
      return { node: page };
    }
    try {
      cAddr = ethers.getAddress(cAddr);
    } catch (e) {
      cAddr = null;
      page.appendChild(errorNotice('Invalid link', 'The contract address in this claim link is not a valid address'));
      return { node: page };
    }
    if (!/^0x[0-9a-fA-F]{64}$/.test(giftId)) {
      page.appendChild(errorNotice('Invalid link', 'The gift id in this claim link is not valid, ask the sender for a new link'));
      return { node: page };
    }
    var capWallet = null;
    try {
      capWallet = new ethers.Wallet(capKeyHex);
    } catch (e) {
      page.appendChild(errorNotice('Invalid signature', 'The claim key in this link is damaged or incomplete, ask the sender for a new link'));
      return { node: page };
    }

    var body = el('section', { class: 'card claim-hero' });
    page.appendChild(body);
    body.appendChild(el('p', { class: 'stat-label' }, ['Checking gift…']));

    var gifts = giftsContractRead(cAddr);

    gifts.getGift(giftId).then(function (g) {
      var status = Number(g.status);
      var isZth = g.token === ethers.ZeroAddress;
      var metaPromise = isZth
        ? Promise.resolve({ symbol: 'ZTH', decimals: 18 })
        : (function () {
            var erc = new ethers.Contract(g.token, [
              'function symbol() view returns (string)',
              'function decimals() view returns (uint8)',
            ], W.readProvider());
            return erc.symbol().then(function (s) {
              return erc.decimals().then(function (d) {
                return { symbol: s, decimals: Number(d) };
              }, function () { return { symbol: s, decimals: 18 }; });
            }, function () { return { symbol: 'token', decimals: 18 }; });
          })();
      var sponsoredPromise = gifts.ACCEPT_TYPEHASH().then(function () { return true; }, function () { return false; });

      return Promise.all([metaPromise, sponsoredPromise]).then(function (res) {
        var meta = res[0];
        var sponsored = res[1];
        var token = meta.symbol;
        var amount = U.fmtUsdLike(g.amount, meta.decimals);
        var expired = Number(g.expiresAt) > 0 && Date.now() / 1000 > Number(g.expiresAt);

        body.innerHTML = '';
        body.appendChild(el('p', { class: 'stat-label' }, ['Someone sent you a gift']));
        body.appendChild(el('div', { class: 'claim-amount', 'data-testid': 'claim-amount' }, [amount + ' ' + token]));
        if (Number(g.expiresAt) > 0) {
          body.appendChild(el('p', { class: 'hint' }, ['Valid until ' + new Date(Number(g.expiresAt) * 1000).toLocaleString('en-US')]));
        }
        body.appendChild(el('div', { class: 'claim-status-badge' }, [statusBadgeForGift(status)]));

        if (status !== 1) {
          body.appendChild(errorNotice(
            status === 2 ? 'Already claimed' : status === 3 ? 'Gift cancelled' : 'Gift not found',
            status === 2 ? 'This gift has already been redeemed' :
            status === 3 ? 'This gift was cancelled by its creator' :
            'This gift does not exist, check the link'
          ));
          return;
        }
        if (expired) {
          body.appendChild(errorNotice('Link expired', 'This gift link has expired and can no longer be claimed'));
          return;
        }
        if (sponsored && capWallet.address.toLowerCase() !== String(g.signer).toLowerCase()) {
          body.appendChild(errorNotice('Invalid signature', 'The claim key in this link does not match this gift, ask the sender for a new link'));
          return;
        }

        var gate = needWallet();
        if (gate) body.appendChild(gate);
        var chainWarn = chainWarning();
        if (chainWarn) body.appendChild(chainWarn);

        var claimBtn = el('button', { class: 'btn primary', type: 'button', 'data-testid': 'button-claim' }, [
          W.state.address ? 'Claim ' + amount + ' ' + token : 'Connect wallet to claim',
        ]);
        var feeNote = el('p', { class: 'hint', style: 'margin-top:12px', 'data-testid': 'claim-fee-note' }, [
          sponsored
            ? 'No ZTH needed: you only sign a message and the network fee is paid by the sender'
            : 'This older gift needs a little ZTH in your wallet to pay the network fee',
        ]);
        var errorHost = el('div', { 'data-testid': 'claim-error-host' });
        body.appendChild(feeNote);
        body.appendChild(el('div', { style: 'margin-top:16px' }, [claimBtn]));
        body.appendChild(errorHost);

        function showError(err) {
          errorHost.innerHTML = '';
          if (err === null) return;
          errorHost.appendChild(errorNotice('Claim failed', giftErrorMessage(err)));
          errorHost.firstChild.style.marginTop = '16px';
        }

        function sendSponsored(recipient) {
          var nonce = g.nonce;
          var digest = claimDigest(cAddr, giftId, recipient, nonce);
          var linkSig = ethers.Signature.from(capWallet.signingKey.sign(digest)).serialized;
          var deadline = Math.floor(Date.now() / 1000) + 900;
          var rp = relayProvider();
          var relay = capWallet.connect(rp);
          var contract = new ethers.Contract(cAddr, C.RoyaGifts.abi, relay);
          U.toast('Sign the claim message in your wallet, no gas is needed');
          return signerOf().then(function (signer) {
            return signer.signTypedData(
              { name: 'ZenithGifts', version: '1', chainId: NET.chainId, verifyingContract: cAddr },
              ACCEPT_TYPES,
              { giftId: giftId, recipient: recipient, nonce: nonce, deadline: deadline }
            );
          }).then(function (accept) {
            var args = [giftId, recipient, nonce, linkSig, deadline, accept];
            return contract.redeemSigned.estimateGas.apply(contract.redeemSigned, args).then(function (est) {
              return rp.getBalance(relay.address).then(function (bal) {
                var gasLimit = est * 12n / 10n;
                var affordable = bal / GAS_PRICE;
                if (affordable < est) {
                  var e = new Error('budget');
                  e.userMessage = 'The gas budget of this gift is used up, ask the sender for a new link';
                  throw e;
                }
                if (affordable < gasLimit) gasLimit = affordable;
                return U.trackTxP('Claim gift', contract.redeemSigned.apply(contract, args.concat([{ gasPrice: GAS_PRICE, gasLimit: gasLimit }])));
              });
            });
          }).then(function (receipt) {
            rp.getBalance(relay.address).then(function (left) {
              var fee = 21000n * GAS_PRICE;
              if (left <= fee * 2n) return;
              return relay.sendTransaction({ to: g.creator, value: left - fee, gasPrice: GAS_PRICE, gasLimit: 21000n });
            }).catch(function () { });
            return receipt;
          });
        }

        function sendLegacy(recipient) {
          var nonce = g.nonce;
          var digest = claimDigest(cAddr, giftId, recipient, nonce);
          var sig = ethers.Signature.from(capWallet.signingKey.sign(digest)).serialized;
          return W.getZthBalance(recipient).then(function (bal) {
            if (bal < GAS_PRICE * 150000n) {
              var e = new Error('gas');
              e.userMessage = 'Your wallet has no ZTH for the network fee of this older gift, ask the sender for a new link';
              throw e;
            }
            return U.trackTxP('Claim gift', contractWrite(cAddr, LEGACY_REDEEM_ABI).then(function (c) {
              return c.redeem(giftId, recipient, nonce, sig);
            }));
          });
        }

        claimBtn.addEventListener('click', function () {
          if (!W.state.address) { document.getElementById('connect-btn').click(); return; }
          if (wrongChain()) return U.toast('Switch to Zenith EVM Testnet first', 'err');
          var recipient = W.state.address;
          showError(null);
          claimBtn.disabled = true;
          gifts.getGift(giftId).then(function (fresh) {
            if (Number(fresh.status) !== 1) {
              var e = new Error('state');
              e.userMessage = Number(fresh.status) === 2 ? 'This gift was already claimed' : 'This gift is no longer available';
              throw e;
            }
            return sponsored ? sendSponsored(recipient) : sendLegacy(recipient);
          }).then(function (receipt) {
            claimBtn.classList.add('hidden');
            feeNote.classList.add('hidden');
            body.appendChild(el('div', { class: 'notice ok', style: 'margin-top:16px; text-align:left', 'data-testid': 'claim-success' }, [
              el('strong', null, ['Gift claimed']),
              el('span', null, [' The transfer is finalized on Canton; the balance will appear in your wallet shortly']),
              receipt && receipt.hash ? el('a', { href: U.explorerUrl('tx', receipt.hash), target: '_blank', rel: 'noopener', style: 'margin-left:8px' }, ['View transaction']) : null,
            ]));
          }).catch(function (err) {
            claimBtn.disabled = false;
            showError(err);
          });
        });
      });
    }).catch(function (e) {
      body.innerHTML = '';
      body.appendChild(errorNotice('Could not read this gift', 'The gift may not exist on this network, or the contract at ' + U.shortAddr(cAddr) + ' is not a ZenithGifts deployment. Check the link and try again'));
    });

    return { node: page };
  }

  function statusBadgeForGift(s) {
    if (s === 1) return el('span', { class: 'badge ok' }, ['Active, ready to claim']);
    if (s === 2) return el('span', { class: 'badge neutral' }, ['Already redeemed']);
    if (s === 3) return el('span', { class: 'badge unknown' }, ['Cancelled']);
    return el('span', { class: 'badge unknown' }, ['Not found']);
  }

  function renderFaucet() {
    var page = el('div', { class: 'stack narrow' });

    page.appendChild(el('div', { class: 'page-head' }, [
      el('h1', { class: 'page-title' }, ['Faucet']),
      el('p', { class: 'page-sub' }, ['Official Zenith testnet sources, no third party contracts involved']),
    ]));

    var gate = needWallet();
    if (gate) page.appendChild(gate);

    page.appendChild(el('section', { class: 'card card-accent' }, [
      el('div', { class: 'card-head' }, [
        el('h2', { class: 'card-title' }, ['CC (Canton Coin)']),
        el('span', { class: 'badge ok' }, ['gateway token']),
      ]),
      el('p', { class: 'card-desc' }, [
        'CC is Canton Coin on the EVM side, with 10 decimals. The Zenith Gateway issues it when Canton Coin moves from Canton to this network, so it never comes out of the ZTH faucet. Send Canton Coin from a Canton wallet to your EVM address in the transfer memo, and read the ',
        el('a', { href: NET.docsUrl, target: '_blank', rel: 'noopener' }, ['official docs']),
        ' for that walkthrough',
      ]),
      el('div', { class: 'kv', style: 'margin-top:12px' }, [
        el('span', { class: 'k' }, ['CC contract']),
        el('span', { class: 'v' }, [el('a', { href: U.explorerUrl('address', NET.tokens.WCC.address), target: '_blank', rel: 'noopener' }, [U.shortAddr(NET.tokens.WCC.address)])]),
      ]),
      el('div', { class: 'kv', style: 'margin-top:8px' }, [
        el('span', { class: 'k' }, ['Decimals']),
        el('span', { class: 'v' }, ['10 (Canton precision)']),
      ]),
      el('div', { class: 'kv', style: 'margin-top:8px' }, [
        el('span', { class: 'k' }, ['DevCC faucet on Canton']),
        el('span', { class: 'v' }, [el('a', { href: 'https://testnet-faucet.canton.foundation/', target: '_blank', rel: 'noopener' }, ['testnet-faucet.canton.foundation'])]),
      ]),
    ]));

    page.appendChild(el('section', { class: 'card' }, [
      el('div', { class: 'card-head' }, [
        el('h2', { class: 'card-title' }, ['ZTH testnet faucet']),
        el('span', { class: 'badge ok' }, ['official']),
      ]),
      el('p', { class: 'card-desc' }, ['ZTH pays for gas, so you need it before deploying contracts or sending transactions. The official explorer faucet drops it straight to your connected wallet']),
      el('a', { class: 'btn secondary wide', href: NET.faucetUrl, target: '_blank', rel: 'noopener' }, ['Open ZTH faucet']),
      el('p', { class: 'card-desc', style: 'margin-top:10px' }, [
        'Faucet link you can copy ',
        el('a', { href: NET.faucetUrl, target: '_blank', rel: 'noopener' }, [NET.faucetUrl]),
      ]),
    ]));

    return { node: page };
  }

  function renderCreateToken() {
    var page = el('div', { class: 'stack' });
    var st = W.state;

    page.appendChild(el('div', { class: 'page-head' }, [
      el('h1', { class: 'page-title' }, ['Create a token']),
      el('p', { class: 'page-sub' }, ['Name it after yourself and launch it on the Zenith testnet in a few clicks']),
      el('div', { class: 'link-row', style: 'margin-top: 12px' }, [
        el('a', { class: 'btn secondary small', href: '#/guide' }, ['Step by step guide']),
      ]),
    ]));

    var blockedRestriction = blockedRestrictionNotice();
    if (blockedRestriction) page.appendChild(blockedRestriction);

    if (!ADDR.factory) {
      page.appendChild(el('div', { class: 'setup-banner' }, [
        el('strong', null, ['Setup required']),
        el('span', null, ['The token factory is not configured yet; set its address in js/config.js and redeploy the site']),
      ]));
      return { node: page };
    }

    var gate = needWallet();
    if (gate) page.appendChild(gate);
    var chainWarn = chainWarning();
    if (chainWarn) page.appendChild(chainWarn);

    var main = el('div', { class: 'stack' });
    page.appendChild(el('div', { class: 'layout' }, [main, window.SIDEBAR.create()]));

    var nameInput = el('input', {
      class: 'input', type: 'text', maxlength: '40', placeholder: 'e.g. Zenith Token',
      'aria-label': 'Token name', 'data-testid': 'input-token-name',
    });
    var symbolInput = el('input', {
      class: 'input mono', type: 'text', maxlength: '11', placeholder: 'e.g. ZNT',
      'aria-label': 'Token symbol', 'data-testid': 'input-token-symbol',
    });
    var supplyInput = el('input', {
      class: 'input', type: 'number', min: '1', step: '1', value: '100000',
      'aria-label': 'Total supply', 'data-testid': 'input-token-supply',
    });
    var priceInput = el('input', {
      class: 'input', type: 'number', min: '0', step: 'any', value: '0.0000001',
      'aria-label': 'Price per token in ZTH', 'data-testid': 'input-token-price',
    });

    var seedRow = row('ZTH you send (seed)', '…');
    var keepRow = row('Tokens you keep (50%)', '…');
    var priceNote = el('p', { class: 'hint', style: 'margin-top:10px' }, []);
    var createBtn = el('button', { class: 'btn primary wide', type: 'button', 'data-testid': 'button-create-token' }, ['Create token']);
    var resultBox = el('div', { class: 'stack hidden' });

    main.appendChild(el('section', { class: 'card' }, [
      el('div', { class: 'card-head' }, [
        el('h2', { class: 'card-title' }, ['Launch your token']),
        el('span', { class: 'badge neutral' }, ['one transaction']),
      ]),
      el('p', { class: 'card-desc' }, [
        'Your token is created on chain, registered for everyone using this app, and paired with your ZTH in a swap pool, which sets its price. Half of the supply stays in your wallet; the other half goes to the pool, and you own the pool',
      ]),
      el('div', { class: 'grid cols-2' }, [
        el('div', { class: 'field' }, [el('label', null, ['Token name']), nameInput]),
        el('div', { class: 'field' }, [el('label', null, ['Symbol']), symbolInput]),
      ]),
      el('div', { class: 'grid cols-2', style: 'margin-top:16px' }, [
        el('div', { class: 'field' }, [el('label', null, ['Total supply']), supplyInput]),
        el('div', { class: 'field' }, [el('label', null, ['Price per token (ZTH)']), priceInput]),
      ]),
      el('div', { class: 'swap-meta', style: 'margin-top:14px' }, [seedRow, keepRow]),
      el('p', { class: 'hint', style: 'margin-top:10px' }, [
        'Keep the launch price low so your token starts cheaper than ZTH, the default already does. Trading can move the price afterwards',
      ]),
      el('div', { style: 'margin-top:16px' }, [createBtn, resultBox]),
    ]));

    function row(k, v) {
      return el('div', { class: 'row' }, [el('span', { class: 'k' }, [k]), el('span', { class: 'v' }, [v])]);
    }

    nameInput.addEventListener('input', function () {
      if (symbolInput.dataset.touched === '1') return;
      var words = nameInput.value.trim().split(/\s+/).filter(Boolean);
      var sug = words.map(function (w) { return w[0] || ''; }).join('').toUpperCase().slice(0, 5);
      if (sug.length >= 2) symbolInput.value = sug;
    });
    symbolInput.addEventListener('input', function () { symbolInput.dataset.touched = '1'; });

    var wccPrice = null;
    function loadWccPrice() {
      var addrs = [ADDR.factory].concat(ADDR.legacyFactories || []);
      addrs.reduce(function (chain, a) {
        return chain.then(function (found) {
          if (found) return found;
          return new ethers.Contract(a, FACTORY_READ_ABI, W.readProvider()).pools(NET.tokens.WCC.address).then(function (p) {
            return p && p !== ethers.ZeroAddress ? p : null;
          });
        });
      }, Promise.resolve(null)).then(function (p) {
        if (!p) return;
        var pool = new ethers.Contract(p, ['function getReserves() view returns (uint256, uint256)'], W.readProvider());
        return pool.getReserves().then(function (r) {
          if (r[1] > 0n) wccPrice = (Number(r[0]) / Number(r[1])) * Math.pow(10, NET.tokens.WCC.decimals - 18);
        });
      }).catch(function () {});
    }
    loadWccPrice();

    function updatePreview() {
      var supply = parseUnitsSafe(String(Math.floor(Number(supplyInput.value) || 0)) || '');
      var price = parseUnitsSafe(priceInput.value || '');
      if (!supply || !price || supply <= 0n || price <= 0n) {
        seedRow.querySelector('.v').textContent = '—';
        keepRow.querySelector('.v').textContent = '—';
        return;
      }
      var seed = (price * supply) / 2n / (10n ** 18n);
      seedRow.querySelector('.v').textContent = U.fmtUsdLike(seed, 18) + ' ZTH';
      keepRow.querySelector('.v').textContent = U.fmtUsdLike(supply / 2n, 18);
    }
    [supplyInput, priceInput].forEach(function (i) { i.addEventListener('input', updatePreview); });
    updatePreview();

    function autoSymbol() {
      var s = (symbolInput.value || '').trim().toUpperCase();
      if (s) return s;
      var words = (nameInput.value || '').trim().split(/\s+/).filter(Boolean);
      s = words.map(function (w) { return w[0] || ''; }).join('').toUpperCase().slice(0, 5);
      return s;
    }

    createBtn.addEventListener('click', function () {
      if (blockedAction()) return;
      if (!st.address) return U.toast('Connect your wallet first', 'err');
      if (wrongChain()) return U.toast('Switch to Zenith EVM Testnet first', 'err');
      var name = (nameInput.value || '').trim();
      var symbol = autoSymbol();
      if (name.length < 1 || name.length > 40) return U.toast('Enter a token name of 1 to 40 characters', 'err');
      if (!/^[A-Z0-9]{2,11}$/.test(symbol)) return U.toast('Enter a symbol of 2 to 11 letters or numbers, e.g. ZNT', 'err');
      var supplyNum = Math.floor(Number(supplyInput.value) || 0);
      if (supplyNum < 1 || supplyNum > 1e12) return U.toast('Enter a total supply between 1 and 1,000,000,000,000', 'err');
      var supply = parseUnitsSafe(String(supplyNum));
      var price = parseUnitsSafe(priceInput.value || '');
      if (!price || price <= 0n) return U.toast('Enter a price per token in ZTH', 'err');
      var seed = (price * supply) / 2n / (10n ** 18n);
      if (seed <= 0n) return U.toast('The seeded amount is too small; increase the price or supply', 'err');

      if (wccPrice != null && Number(priceInput.value) >= wccPrice) {
        U.toast('Heads up: this price is at or above CC, consider a lower price so your token stays cheaper', 'warn');
      }

      createBtn.disabled = true;
      var txLabel = 'Create token ' + symbol;
      var txPromise = W.getZthBalance(st.address).then(function (bal) {
        if (bal < seed) throw new Error('Not enough ZTH: you need about ' + ethers.formatUnits(seed, 18).slice(0, 8) + ' ZTH (seed + gas)');
        return contractWrite(ADDR.factory, C.RoyaFactory.abi);
      }).then(function (f) {
        return f.createToken(name, symbol, supply, 5000, { value: seed });
      });

      U.trackTxP(txLabel, txPromise).then(function (receipt) {
        var tokenAddr = null, poolAddr = null;
        try {
          var iface = new ethers.Interface(C.RoyaFactory.abi);
          for (var i = 0; i < receipt.logs.length; i++) {
            try {
              var d = iface.parseLog(receipt.logs[i]);
              if (d && d.name === 'TokenCreated') { tokenAddr = d.args.token; poolAddr = d.args.pool; }
            } catch (e) { }
          }
        } catch (e) { }
        if (!tokenAddr) return U.toast('Token created, but its address could not be read from the receipt; check the explorer link in your activity', 'warn');

        return W.readProvider().getBlock(receipt.blockNumber).then(function (blk) {
          return { tokenAddr: tokenAddr, poolAddr: poolAddr, ts: Number(blk.timestamp) };
        });
      }).then(function (info) {
        if (!info) return;
        var fmtSupply = ethers.formatUnits(parseUnitsSafe(String(supplyNum)), 18);
        var fmtKeep = ethers.formatUnits(parseUnitsSafe(String(supplyNum)) / 2n, 18);
        resultBox.classList.remove('hidden');
        resultBox.innerHTML = '';
        resultBox.appendChild(el('div', { class: 'notice ok' }, [
          el('strong', null, [esc(name) + ' (' + esc(symbol) + ') is live on the Zenith testnet']),
          el('span', null, ['It is registered for everyone and immediately swappable against ZTH on the Swap page (and against any token with a funded pool)']),
        ]));
        resultBox.appendChild(el('div', { class: 'stat-grid' }, [
          el('div', null, [el('div', { class: 'stat-label' }, ['Token']), el('span', { class: 'stat-value small mono' }, [el('a', { href: U.explorerUrl('address', info.tokenAddr), target: '_blank', rel: 'noopener' }, [info.tokenAddr])])]),
          el('div', null, [el('div', { class: 'stat-label' }, ['Pool']), el('span', { class: 'stat-value small mono' }, [el('a', { href: U.explorerUrl('address', info.poolAddr), target: '_blank', rel: 'noopener' }, [info.poolAddr])])]),
          el('div', null, [el('div', { class: 'stat-label' }, ['Total supply']), el('span', { class: 'stat-value' }, [U.fmtUsdLike(parseUnitsSafe(String(supplyNum)), 18)])]),
          el('div', null, [el('div', { class: 'stat-label' }, ['Your tokens (50%)']), el('span', { class: 'stat-value' }, [U.fmtUsdLike(parseUnitsSafe(String(supplyNum)) / 2n, 18)])]),
          el('div', null, [el('div', { class: 'stat-label' }, ['Price']), el('span', { class: 'stat-value' }, [priceInput.value + ' ZTH'])]),
          el('div', null, [el('div', { class: 'stat-label' }, ['Deployed at']), el('span', { class: 'stat-value small' }, [new Date(info.ts * 1000).toLocaleString('en-US')])]),
        ]));
        resultBox.appendChild(el('div', { class: 'link-row' }, [
          el('a', { class: 'btn primary small', href: '#/swap' }, ['Swap it now']),
          el('button', { class: 'btn ghost small', type: 'button', onclick: function () { copyText(info.tokenAddr); } }, ['Copy token address']),
        ]));
        resultBox.appendChild(el('p', { class: 'hint' }, [
          'Deployment time, supply and price are also always visible on the Swap page and in the explorer',
        ]));
        U.toast('Token ' + symbol + ' created');
        renderRecent();
      }, function (err) {
      }).finally(function () { createBtn.disabled = false; });
    });

    var recentBox = el('div', { class: 'stack' });
    var recentCard = el('section', { class: 'card' }, [
      el('div', { class: 'card-head' }, [
        el('h2', { class: 'card-title' }, ['Recently created tokens']),
        el('span', { class: 'stat-label' }, ['everyone on this app']),
      ]),
      el('p', { class: 'card-desc' }, ['Every token created through this app is registered on chain and appears here and on the Swap page for all visitors']),
      recentBox,
    ]);
    main.appendChild(recentCard);

    function renderRecent() {
      recentBox.innerHTML = '';
      recentBox.appendChild(el('div', { class: 'empty' }, ['Loading…']));
      loadTokenList().then(function (list) {
        var customs = list.filter(function (t) { return !t.native && t.key !== 'WCC'; });
        if (!customs.length) {
          recentBox.innerHTML = '';
          recentBox.appendChild(el('div', { class: 'empty' }, ['No tokens created yet. Yours could be the first']));
          return;
        }
      var swapRead = new ethers.Contract(ADDR.swap, C.RoyaSwap.abi, W.readProvider());
      return Promise.all(customs.map(function (t) {
        if (t.native) return Promise.resolve();
        return swapRead.rateOf(t.address).then(function (r) {
          t.rate = window.ADMIN ? window.ADMIN.visibleSwapRate(t, r) : BigInt(r);
        }).catch(function () { t.rate = 0n; });
      })).then(function () {
        recentBox.innerHTML = '';
        customs.sort(function (a, b) { return (b.createdTs || 0) - (a.createdTs || 0); });
        customs.forEach(function (t) {
          var price = t.rate && t.rate > 0n ? Number(10n ** BigInt(t.decimals || 18)) / Number(t.rate) : null;
          var sup = t.supply != null ? Number(t.supply) / 1e18 : null;
          var supTxt = sup == null ? '' :
            (sup >= 1e6 ? (sup / 1e6).toFixed(1).replace(/\.0$/, '') + 'M' :
             sup >= 1e3 ? (sup / 1e3).toFixed(1).replace(/\.0$/, '') + 'K' :
             String(Math.round(sup)));
          recentBox.appendChild(el('div', { class: 'activity-item' }, [
            el('span', { class: 'token-dot ' + tokenColorClass(t.key) }, [(t.symbol || '?')[0]]),
            el('div', null, [
              el('div', { class: 'title' }, [esc(t.name || 'Token') + ' (' + esc(t.symbol || '?') + ')']),
              el('div', { class: 'meta' }, [
                'by ' + U.shortAddr(t.creator) + (t.createdTs ? ' · ' + U.timeAgo(t.createdTs * 1000) : ''),
              ]),
            ]),
            el('span', { class: 'spacer' }),
            el('div', { style: 'text-align:right' }, [
              el('div', { class: 'meta' }, [supTxt ? supTxt + ' supply' : '']),
              el('div', { class: 'meta' }, [price != null && price > 0 ? price.toPrecision(3) + ' ZTH' : 'no price yet']),
              el('a', { class: 'meta mono', href: U.explorerUrl('address', t.address), target: '_blank', rel: 'noopener' }, [U.shortAddr(t.address)]),
            ]),
          ]));
        });
      });
      }).catch(function () {
        recentBox.innerHTML = '';
        recentBox.appendChild(el('div', { class: 'empty' }, ['Could not load the token list']));
      });
    }
    renderRecent();

    return { node: page };
  }

  var BURN_ABI = [
    'function name() view returns (string)',
    'function symbol() view returns (string)',
    'function decimals() view returns (uint8)',
    'function totalSupply() view returns (uint256)',
    'function balanceOf(address) view returns (uint256)',
    'function burn(uint256 amount)',
  ];
  var BURN_SELECTOR = '0x42966c68';

  function renderBurn() {
    var page = el('div', { class: 'stack narrow' });
    var st = W.state;

    page.appendChild(el('div', { class: 'page-head' }, [
      el('h1', { class: 'page-title' }, ['Burn Tokens']),
      el('p', { class: 'page-sub' }, ['Destroy your own tokens and lower the total supply']),
    ]));

    var gate = needWallet();
    if (gate) page.appendChild(gate);
    var chainWarn = chainWarning();
    if (chainWarn) page.appendChild(chainWarn);

    var addrInput = el('input', {
      class: 'input mono', type: 'text', placeholder: '0x…', spellcheck: 'false', autocomplete: 'off',
      'aria-label': 'Token contract address', 'data-testid': 'input-burn-address',
    });
    var amountInput = el('input', {
      class: 'input', type: 'number', min: '0', step: 'any', placeholder: '0.0',
      'aria-label': 'Amount to burn', 'data-testid': 'input-burn-amount',
    });
    var maxBtn = el('button', { class: 'btn ghost small', type: 'button' }, ['Max']);
    var info = el('p', { class: 'hint', style: 'margin-top:12px', 'data-testid': 'burn-info' });
    var errorBox = el('div', { class: 'notice error hidden', role: 'alert', style: 'margin-top:12px', 'data-testid': 'burn-error' });
    var resultBox = el('div', { class: 'stack hidden', 'data-testid': 'burn-result' });
    var burnBtn = el('button', { class: 'btn primary wide', type: 'button', 'data-testid': 'button-burn' }, ['Burn']);

    page.appendChild(el('section', { class: 'card' }, [
      el('div', { class: 'card-head' }, [
        el('h2', { class: 'card-title' }, ['Burn your tokens']),
        el('span', { class: 'badge neutral' }, ['tokens made in this app']),
      ]),
      el('p', { class: 'card-desc' }, [
        'Enter the contract address of a token you created and the amount you want to destroy. The tokens leave your wallet for good and the total supply goes down',
      ]),
      el('div', { class: 'field' }, [el('label', null, ['Token contract address']), addrInput]),
      el('div', { class: 'field', style: 'margin-top:16px' }, [
        el('label', null, ['Amount to burn']),
        el('div', { class: 'input-row' }, [amountInput, maxBtn]),
      ]),
      info,
      errorBox,
      el('div', { style: 'margin-top:16px' }, [burnBtn]),
      resultBox,
    ]));

    var current = null;

    function fail(msg) {
      errorBox.textContent = msg || '';
      errorBox.classList.toggle('hidden', !msg);
    }

    function inspect() {
      current = null;
      info.textContent = '';
      resultBox.classList.add('hidden');
      var raw = addrInput.value.trim();
      if (!raw) return fail('');
      if (!ethers.isAddress(raw)) return fail('This is not a valid token address, check it and try again');
      var address = ethers.getAddress(raw);
      fail('');
      info.textContent = 'Reading token…';
      var provider = W.readProvider();
      provider.getCode(address).then(function (code) {
        if (!code || code === '0x') throw new Error('No token contract exists at this address on Zenith testnet');
        var erc = new ethers.Contract(address, BURN_ABI, provider);
        var probe = provider.call({ from: st.address || ethers.ZeroAddress, to: address, data: BURN_SELECTOR + '0'.repeat(64) }).catch(function () {
          throw new Error('This token has no burn function');
        });
        return probe.then(function () { return Promise.all([
          erc.symbol(),
          erc.decimals().then(Number, function () { return 18; }),
          erc.totalSupply(),
          st.address ? erc.balanceOf(st.address) : Promise.resolve(null),
        ]).then(function (r) {
          if (addrInput.value.trim() !== raw) return;
          current = { address: address, symbol: r[0], decimals: r[1], supply: r[2], balance: r[3] };
          info.textContent = 'Total supply ' + U.fmtUsdLike(r[2], r[1]) + ' ' + r[0] +
            (r[3] != null ? ' · your balance ' + U.fmtUsdLike(r[3], r[1]) + ' ' + r[0] : '');
        }); });
      }).catch(function (e) {
        if (addrInput.value.trim() !== raw) return;
        info.textContent = '';
        fail(e && /No token|no burn/.test(e.message) ? e.message : 'This address does not look like a token contract');
      });
    }

    addrInput.addEventListener('input', inspect);
    maxBtn.addEventListener('click', function () {
      if (current && current.balance != null) amountInput.value = ethers.formatUnits(current.balance, current.decimals);
    });

    burnBtn.addEventListener('click', function () {
      fail('');
      resultBox.classList.add('hidden');
      if (!st.address) return fail('Connect your wallet first');
      if (wrongChain()) return fail('Switch your wallet to Zenith EVM Testnet first');
      var raw = addrInput.value.trim();
      if (!raw) return fail('Enter the token contract address');
      if (!ethers.isAddress(raw)) return fail('This is not a valid token address, check it and try again');
      if (!current || current.address.toLowerCase() !== raw.toLowerCase()) return fail('Wait for the token details to load, or this address is not a burnable token');
      var amt = parseUnitsSafe(amountInput.value || '', current.decimals);
      if (!amt || amt <= 0n) return fail('Enter an amount greater than zero');
      var tok = current;
      burnBtn.disabled = true;
      var erc = new ethers.Contract(tok.address, BURN_ABI, W.readProvider());
      erc.balanceOf(st.address).then(function (bal) {
        if (bal < amt) throw new Error('Not enough tokens: you want to burn ' + U.fmtUsdLike(amt, tok.decimals) + ' ' + tok.symbol + ' but your balance is ' + U.fmtUsdLike(bal, tok.decimals) + ' ' + tok.symbol);
        return W.getZthBalance(st.address);
      }).then(function (zth) {
        if (zth < GAS_PRICE * 60000n) throw new Error('Not enough ZTH to pay the network fee, get some from the faucet first');
        return U.trackTxP('Burn ' + tok.symbol, contractWrite(tok.address, BURN_ABI).then(function (c) { return c.burn(amt); }));
      }).then(function (receipt) {
        return erc.totalSupply().then(function (supply) {
          tok.supply = supply;
          resultBox.classList.remove('hidden');
          resultBox.innerHTML = '';
          resultBox.appendChild(el('div', { class: 'notice ok', style: 'margin-top:16px' }, [
            el('strong', null, [U.fmtUsdLike(amt, tok.decimals) + ' ' + tok.symbol + ' burned']),
            el('span', null, [' New total supply ' + U.fmtUsdLike(supply, tok.decimals) + ' ' + tok.symbol]),
            receipt && receipt.hash ? el('a', { href: U.explorerUrl('tx', receipt.hash), target: '_blank', rel: 'noopener', style: 'margin-left:8px' }, ['View transaction']) : null,
          ]));
          amountInput.value = '';
          inspect();
          resultBox.classList.remove('hidden');
        });
      }).catch(function (err) {
        var rejected = err && (err.code === 'ACTION_REJECTED' || err.code === 4001);
        fail(rejected ? 'You declined the transaction in your wallet' : String((err && (err.userMessage || err.shortMessage || err.message)) || err).slice(0, 220));
      }).finally(function () { burnBtn.disabled = false; });
    });

    return { node: page };
  }

  function iconSwap() {
    return '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m16 3 4 4-4 4M20 7H4M8 21l-4-4 4-4M4 17h16"/></svg>';
  }
  function iconGift() {
    return '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="8" width="18" height="4" rx="1"/><path d="M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7M12 8v13"/></svg>';
  }
  function iconDroplet() {
    return '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2.7S6 10 6 14a6 6 0 0 0 12 0c0-4-6-11.3-6-11.3Z"/></svg>';
  }
  function iconLab() {
    return '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 2v6L4 20a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1L14 8V2M8 2h8"/></svg>';
  }
  function iconUpDown() {
    return '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m7 16 4 4 4-4M17 8l-4-4-4 4"/></svg>';
  }

  function renderGuide() {
    var page = el('div', { class: 'stack narrow' });
    page.appendChild(el('div', { class: 'page-head' }, [
      el('h1', { class: 'page-title' }, ['Step by step guide']),
      el('p', { class: 'page-sub' }, ['Guide · Create token & Swap']),
    ]));

    var step = function (num, title, nodes) {
      return el('div', { class: 'guide-step' }, [
        el('span', { class: 'num' }, [num]),
        el('div', { class: 'guide-step-text' }, [el('p', { class: 'guide-step-title' }, [title])].concat(nodes)),
      ]);
    };
    var txt = function (t) { return el('p', { class: 'guide-step-body' }, Array.isArray(t) ? t : [t]); };
    var link = function (href, label) { return el('a', { href: href, target: '_blank', rel: 'noopener' }, [label]); };

    var card1 = el('section', { class: 'card' }, [
      el('h2', { class: 'card-title' }, ['Before you start']),
      step('1', 'Connect your wallet', [
        txt(['Press the "Connect wallet" button at the top of the page and pick your wallet (MetaMask or Rabby). The app automatically adds the Zenith EVM Testnet network (chain ID 936486) to your wallet; if an "Add network" prompt appears, approve it. If you are on a different network, switch to this one inside your wallet']),
      ]),
      step('2', 'Get test tokens', [
        txt(['You need a small amount of ZTH to pay for gas. Request it from the ', link('https://explorer.testnet.zenith.network/faucet', 'official ZTH faucet'), '. The second listed token, CC, arrives from Canton through the Zenith Gateway; the docs describe that workflow']),
      ]),
      step('3', 'Security note', [
        txt(['Never enter your private key or recovery phrase on any website. This app never asks for them; your keys always stay inside your own wallet']),
      ]),
    ]);

    var card2 = el('section', { class: 'card' }, [
      el('h2', { class: 'card-title' }, ['Creating your token']),
      step('4', 'Fill in four fields', [
        txt(['Open the "Create token" page. Choose a name (for example your own name), a symbol, the total supply and the price per token in ZTH. Everything is prefilled with sensible defaults, so usually you only type the name. Half of the supply stays in your wallet; the other half is paired with the ZTH you send']),
      ]),
      step('5', 'Confirm in your wallet', [
        txt(['Press "Create token" and approve the transaction in your wallet. One transaction does everything: it creates the token, registers it for every visitor of this app, deploys its swap pool and seeds it with your ZTH, which sets the price']),
      ]),
      step('6', 'Your token card', [
        txt(['After the transaction is confirmed you get a summary with the token and pool addresses, the total supply, your share, the price and the deployment time. The token immediately appears in the Swap page dropdowns for everyone']),
      ]),
    ]);

    var card3 = el('section', { class: 'card' }, [
      el('h2', { class: 'card-title' }, ['Swapping tokens']),
      step('7', 'Pick two tokens', [
        txt(['On the Swap page choose the token you pay and the token you receive. ZTH, CC and every token created on this app are available. Every trade is a direct exchange at the fixed standard rate of the token']),
      ]),
      step('8', 'Fixed rates and live balances', [
        txt(['Rates are fixed per token and always shown before you confirm, with no price impact. Your live balances for every token you hold are listed at the bottom of the Swap page, read straight from the chain']),
      ]),
      step('9', 'Security note', [
        txt(['Never enter your private key or recovery phrase on any website. This app only asks your own wallet to sign; all keys stay in your wallet. Testnet tokens have no value']),
      ]),
    ]);

    var card4 = el('section', { class: 'card' }, [
      el('h2', { class: 'card-title' }, ['Useful links']),
      txt([link('https://docs.zenith.network/zenith-testnet', 'Official Zenith Testnet docs'), ' with the full network, wallet and deployment guide']),
      txt([link('https://explorer.testnet.zenith.network', 'Zenith Testnet explorer'), ' to browse transactions and contracts']),
      txt([link('https://explorer.testnet.zenith.network/faucet', 'ZTH faucet'), ' for test tokens to pay gas']),
      txt([el('a', { href: '#/contracts' }, ['Back to Create token'])]),
    ]);

    page.appendChild(card1);
    page.appendChild(card2);
    page.appendChild(card3);
    page.appendChild(card4);
    return { node: page };
  }

  function parseHash() {
    var h = location.hash.replace(/^#/, '') || '/';
    var parts = h.split('?');
    return { route: parts[0] || '/', query: new URLSearchParams(parts[1] || '') };
  }

  function render() {
    ADDR = window.ZENITH.getAddresses();
    var parsed = parseHash();
    var route = parsed.route;
    var result;
    switch (route) {
      case '/': result = renderDashboard(); break;
      case '/swap': result = renderSwap(); break;
      case '/gifts': result = renderGifts(); break;
      case '/claim': result = renderClaim(parsed.query); break;
      case '/faucet': result = renderFaucet(); break;
      case '/contracts': result = renderCreateToken(); break;
      case '/burn': result = renderBurn(); break;
      case '/guide': result = renderGuide(); break;
      case '/admin': result = window.ADMIN ? window.ADMIN.render() : { node: el('div', { class: 'card' }, [el('h2', { class: 'card-title' }, ['Page not found'])]) }; break;
      default:
        result = { node: el('div', { class: 'card' }, [
          el('h2', { class: 'card-title' }, ['Page not found']),
          el('p', { class: 'card-desc' }, ['The page you are looking for does not exist']),
          el('a', { class: 'btn primary', href: '#/' }, ['Back to dashboard']),
        ]) };
    }
    app.innerHTML = '';
    app.appendChild(result.node);
    currentPage = result;
    if (route === '/claim') window.scrollTo(0, 0);
    if (typeof result.afterMount === 'function') {
      try { result.afterMount(); } catch (e) { console.warn('afterMount', e); }
    }

    document.querySelectorAll('.nav-link').forEach(function (l) {
      l.classList.toggle('active', l.getAttribute('data-route') === route);
    });

    var btn = document.getElementById('connect-btn');
    if (W.state.address) {
      btn.textContent = U.shortAddr(W.state.address);
      btn.title = W.state.address + ' (click to switch wallet)';
    } else {
      btn.textContent = 'Connect wallet';
      btn.title = '';
    }
    var pill = document.getElementById('net-pill');
    var connected = !!W.state.address;
    var rightChain = Number(W.state.chainId) === NET.chainId;
    pill.classList.toggle('bad', connected && !rightChain);
    pill.childNodes[pill.childNodes.length - 1].textContent = connected && !rightChain ? ' Wrong chain' : ' Testnet';

    var adminBtn = document.getElementById('admin-btn');
    if (adminBtn) adminBtn.hidden = route !== '/';
  }

  window.addEventListener('hashchange', render);
  window.ON_WALLET_CHANGE = function () { render(); };

  var booted = false;
  function bootRender() {
    if (booted) return;
    booted = true;
    render();
  }
  Promise.race([
    W.init().then(function () { return W.trySilentReconnect(); }),
    new Promise(function (resolve) { setTimeout(resolve, 10000); }),
  ]).then(bootRender, bootRender);

  document.getElementById('newtab-btn').addEventListener('click', function () {
    window.open(location.href, '_blank', 'noopener');
  });

  /* the header control puts the testnet into the wallet that is in use, a
     wallet that does not hold the chain takes it without leaving the page */
  document.getElementById('btn-add-network').addEventListener('click', function (event) {
    var btn = event.currentTarget;
    btn.disabled = true;
    W.addNetwork().then(function (result) {
      U.toast(result === 'present' ? 'Your wallet is already on ' + NET.name : NET.name + ' is now in your wallet');
    }).catch(function (err) {
      U.toast(String((err && err.message) || err), 'err');
    }).then(function () {
      btn.disabled = false;
    });
  });

  var adminBtn = document.getElementById('admin-btn');
  if (adminBtn) adminBtn.addEventListener('click', function () {
    location.hash = '#/admin';
  });
})();
