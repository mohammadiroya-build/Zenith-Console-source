(function () {
  'use strict';

  var NET = window.ZENITH.NETWORK;
  var U = window.UTIL;

  var IS_FRAMED = false;
  try { IS_FRAMED = window.self !== window.top; } catch (e) { IS_FRAMED = true; }

  function withTimeout(promise, ms, message) {
    return Promise.race([
      promise,
      new Promise(function (_, reject) {
        setTimeout(function () {
          var e = new Error(message);
          e.code = 'WALLET_TIMEOUT';
          reject(e);
        }, ms);
      }),
    ]);
  }

  var state = {
    address: null,
    chainId: null,
    provider: null,
    raw: null,
    wallets: [],
    /* true while the live provider came from a WalletConnect session */
    walletConnect: false,
  };

  function discoverWallets() {
    var found = [];
    function onAnnounce(event) {
      var d = event.detail;
      if (!d || !d.info) return;
      if (found.some(function (w) { return w.uuid === d.info.uuid; })) return;
      found.push({ uuid: d.info.uuid, name: d.info.name, icon: d.info.icon, provider: d.provider });
    }
    window.addEventListener('eip6963:announceProvider', onAnnounce);
    window.dispatchEvent(new Event('eip6963:requestProvider'));
    return found;
  }

  function anyProvider() {
    if (IS_FRAMED) return [];
    if (state.wallets.length) return state.wallets;
    if (window.ethereum) {
      var legacy = {
        uuid: 'legacy-ethereum',
        name: (window.ethereum.isMetaMask && 'MetaMask') ||
              (window.ethereum.isRabby && 'Rabby') ||
              (window.ethereum.isCoinbaseWallet && 'Coinbase Wallet') ||
              'Browser wallet',
        icon: null,
        provider: window.ethereum,
      };
      return [legacy];
    }
    return [];
  }

  var publicRpc = null;
  var publicRpcOk = false;

  // The public node refuses (429) when too many calls are in flight from one
  // address, and a refused read looked like a token without a swap rate or an
  // once, and a refused read looked like a token without a swap rate or an
  // empty token list. Reads are sent through a small queue (a few at a time)
  // and a refused or dropped read is repeated after a short pause.
  var RPC_SLOTS = 1;
  var RPC_TRIES = 8;

  // Answers that can never change (token name, symbol, decimals and the
  // append-only factory registry) are kept for the whole page session, and
  // identical reads that are in flight at the same moment share one request.
  var FIXED_CALLS = ['name()', 'symbol()', 'decimals()', 'tokenAt(uint256)', 'tokenCount()']
    .filter(function (sig) { return sig !== 'tokenCount()'; })
    .map(function (sig) { return ethers.id(sig).slice(0, 10); });

  function isFixedRead(text) {
    try {
      var j = JSON.parse(text);
      if (Array.isArray(j) || j.method !== 'eth_call') return false;
      var data = String(j.params[0].data || j.params[0].input || '');
      return FIXED_CALLS.indexOf(data.slice(0, 10)) !== -1;
    } catch (e) { return false; }
  }

  function pacedRequest(url) {
    var req = new ethers.FetchRequest(url);
    var send = ethers.FetchRequest.createGetUrlFunc();
    var busy = 0;
    var waiting = [];
    var fixed = {};
    var flying = {};

    function pump() {
      while (busy < RPC_SLOTS && waiting.length) waiting.shift()();
    }

    function pause(ms) {
      return new Promise(function (resolve) { setTimeout(resolve, ms); });
    }

    function attempt(request, signal, n) {
      return send(request, signal).then(function (resp) {
        var code = resp && resp.statusCode;
        if ((code === 429 || code >= 500) && n < RPC_TRIES) {
          var hint = Number(resp.headers && resp.headers['retry-after']) || 1;
          return pause(Math.max(1, hint) * 1000 + Math.floor(Math.random() * 400)).then(function () {
            return attempt(request, signal, n + 1);
          });
        }
        return resp;
      }, function (err) {
        if (n >= RPC_TRIES) throw err;
        return pause(250 * (n + 1)).then(function () { return attempt(request, signal, n + 1); });
      });
    }

    function queued(request, signal) {
      return new Promise(function (resolve, reject) {
        waiting.push(function () {
          busy++;
          attempt(request, signal, 0).then(resolve, reject).then(function () {
            busy--;
            pump();
          });
        });
        pump();
      });
    }

    function dec(u8) { return new TextDecoder().decode(u8); }
    function enc(str) { return new TextEncoder().encode(str); }
    function keyOf(item) {
      var c = {};
      Object.keys(item).forEach(function (k) { if (k !== 'id') c[k] = item[k]; });
      return JSON.stringify(c);
    }
    function fixedItem(item) {
      return isFixedRead(JSON.stringify(item));
    }

    req.getUrlFunc = function (request, signal) {
      var items = null, single = false;
      try {
        if (request.body) {
          var parsed = JSON.parse(dec(request.body));
          if (Array.isArray(parsed)) items = parsed;
          else { items = [parsed]; single = true; }
        }
      } catch (e) { }
      if (!items) return queued(request, signal);

      var answers = new Array(items.length);
      var need = [];
      var waits = [];
      items.forEach(function (item, i) {
        var key = keyOf(item);
        if (fixed[key]) { answers[i] = Object.assign({}, fixed[key], { id: item.id }); return; }
        if (flying[key]) {
          waits.push(flying[key].then(function (r) { answers[i] = Object.assign({}, r, { id: item.id }); }));
          return;
        }
        need.push({ i: i, key: key, item: item });
      });

      var sent = Promise.resolve();
      var meta = { statusCode: 200, statusMessage: 'OK', headers: { 'content-type': 'application/json' } };
      if (need.length) {
        var body = need.map(function (n) { return n.item; });
        var once = Promise.resolve();
        var out = new Promise(function (resolve, reject) {
          var r2 = new ethers.FetchRequest(request.url);
          r2.method = request.method;
          r2.timeout = request.timeout;
          Object.keys(request.headers || {}).forEach(function (h) { r2.setHeader(h, request.headers[h]); });
          r2.body = enc(JSON.stringify(single ? body[0] : body));
          once = queued(r2, signal).then(resolve, reject);
        });
        var shared = out.then(function (resp) {
          meta = resp;
          if (resp.statusCode !== 200) throw resp;
          var j = JSON.parse(dec(resp.body));
          if (!Array.isArray(j)) j = [j];
          return j;
        });
        need.forEach(function (n, idx) {
          var one = shared.then(function (list) {
            var hit = list.filter(function (r) { return r && r.id === n.item.id; })[0] || list[idx];
            return hit;
          });
          flying[n.key] = one;
          one.then(function (r) {
            delete flying[n.key];
            if (r && !r.error && fixedItem(n.item)) fixed[n.key] = r;
          }, function () { delete flying[n.key]; });
        });
        sent = shared.then(function (list) {
          need.forEach(function (n, idx) {
            answers[n.i] = list.filter(function (r) { return r && r.id === n.item.id; })[0] || list[idx];
          });
        });
      }
      return Promise.all(waits.concat([sent])).then(function () {
        var payload = single ? answers[0] : answers;
        return { statusCode: 200, statusMessage: 'OK', headers: meta.headers || {}, body: enc(JSON.stringify(payload)) };
      }, function (resp) {
        if (resp && resp.statusCode) return resp;
        throw resp;
      });
    };
    return req;
  }

  function initPublicRpc() {
    // The node rejects any JSON-RPC batch with more than 20 calls, and the
    // default batching merges a full page load into one oversized batch that
    // fails as a whole. Batches of ten stay under that limit and cut the
    // number of requests the node has to count.
    publicRpc = new ethers.JsonRpcProvider(pacedRequest(NET.rpcUrl), undefined, { staticNetwork: true, batchMaxCount: 10 });
    return withTimeout(publicRpc.getNetwork(), 8000, 'rpc unreachable').then(function () {
      publicRpcOk = true;
      return true;
    }).catch(function () {
      publicRpcOk = false;
      return false;
    });
  }

  function readProvider() {
    if (publicRpcOk) return publicRpc;
    if (state.provider) return state.provider;
    return publicRpc;
  }

  /* ===== WalletConnect =====
     The standard connector for wallets that are not injected into the page:
     every mobile wallet and every extension that supports it. Both libraries
     are fetched only when the option is picked, so a visitor who uses a
     browser wallet never downloads them. Keys never leave the wallet. */

  var WC_PROVIDER_MODULE = 'https://esm.sh/@walletconnect/ethereum-provider@2.17.2';
  var WC_MODAL_MODULE = 'https://esm.sh/@walletconnect/modal@2.7.0';
  var WC_FLAG = 'zenith-console.walletconnect';

  var WC_ICON = 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 32 32%22%3E%3Crect width=%2232%22 height=%2232%22 rx=%229%22 fill=%22%233b99fc%22/%3E%3Cpath d=%22M9.6 12.6c3.5-3.4 9.3-3.4 12.8 0l.4.4c.2.2.2.5 0 .7l-1.5 1.4c-.1.1-.2.1-.3 0l-.6-.5c-2.4-2.4-6.4-2.4-8.8 0l-.6.6c-.1.1-.2.1-.3 0l-1.5-1.4c-.2-.2-.2-.5 0-.7z%22 fill=%22%23fff%22/%3E%3Cpath d=%22M24.5 15.4l1.3 1.3c.2.2.2.5 0 .7l-6 5.8c-.2.2-.5.2-.7 0l-4.2-4.1c0-.1-.1-.1-.2 0l-4.2 4.1c-.2.2-.5.2-.7 0l-6-5.8c-.2-.2-.2-.5 0-.7l1.3-1.3c.2-.2.5-.2.7 0l4.2 4.1c0 .1.1.1.2 0l4.2-4.1c.2-.2.5-.2.7 0l4.2 4.1c0 .1.1.1.2 0l4.2-4.1c.2-.2.5-.2.7 0z%22 fill=%22%23fff%22/%3E%3C/svg%3E';

  var wc = {
    provider: null,
    loading: null,
    connecting: null,
    modal: null,
    modalLoading: null,
    opened: false,
    onClose: null,
  };

  function wcEnabled() {
    return !!(NET.walletConnectProjectId);
  }

  function wcFlagOn() {
    try { return window.localStorage.getItem(WC_FLAG) === '1'; } catch (e) { return false; }
  }

  function setWcFlag(on) {
    try {
      if (on) window.localStorage.setItem(WC_FLAG, '1');
      else window.localStorage.removeItem(WC_FLAG);
    } catch (e) {
    }
  }

  function wcTheme() {
    var t = (document.documentElement.getAttribute('data-theme') || '').toLowerCase();
    return /midnight|dark/.test(t) ? 'dark' : 'light';
  }

  function loadWcProvider() {
    if (wc.loading) return wc.loading;
    wc.loading = import(WC_PROVIDER_MODULE).then(function (mod) {
      var Provider = mod.EthereumProvider || (mod.default && mod.default.EthereumProvider);
      if (!Provider || typeof Provider.init !== 'function') {
        throw new Error('WalletConnect could not be started, try a different wallet');
      }
      return Provider;
    }).catch(function () {
      wc.loading = null;
      throw new Error('WalletConnect could not be loaded, check your connection or use a browser wallet instead');
    });
    return wc.loading;
  }

  function walletConnectProvider() {
    if (wc.provider) return Promise.resolve(wc.provider);
    return loadWcProvider().then(function (Provider) {
      var rpcMap = {};
      rpcMap[NET.chainId] = NET.rpcUrl;
      return Provider.init({
        projectId: NET.walletConnectProjectId,
        /* The Zenith network is offered as an optional session chain. A wallet
           only has to approve the session, it is never forced to accept a chain
           it does not list, which is what makes wallets refuse the pairing with
           an eip155:936486 error when the chain is required. A wallet that does
           support the network lands on it directly and the session starts on
           that chain. */
        optionalChains: [NET.chainId],
        /* the relay passes the network to the wallet so it can add the chain
           while pairing; nothing is sent to the node from here */
        rpcMap: rpcMap,
        showQrModal: false,
        metadata: {
          name: 'Zenith Console',
          description: 'Testnet console on the Zenith EVM network',
          url: location.origin + location.pathname,
          icons: [location.origin + '/assets/logos/zenith-mark.svg'],
        },
      });
    }).then(function (provider) {
      wc.provider = provider;
      provider.on('display_uri', function (uri) {
        wcShowModal(uri);
      });
      provider.on('disconnect', function () {
        if (!state.walletConnect) return;
        /* the wallet ended the session on its side */
        state.walletConnect = false;
        setWcFlag(false);
        state.address = null;
        state.chainId = null;
        state.provider = null;
        state.raw = null;
        if (typeof window.ON_WALLET_CHANGE === 'function') window.ON_WALLET_CHANGE();
      });
      return provider;
    });
  }

  /* the standard dialog the rest of the ecosystem shows: every wallet from
     the registry, search, an app list on a phone and a code on a desktop */
  function wcCreateModal() {
    if (wc.modal) return Promise.resolve(wc.modal);
    if (wc.modalLoading) return wc.modalLoading;
    wc.modalLoading = import(WC_MODAL_MODULE).then(function (mod) {
      var Modal = mod.WalletConnectModal || (mod.default && mod.default.WalletConnectModal);
      if (!Modal) throw new Error('The wallet dialog is not available');
      var instance = new Modal({
        projectId: NET.walletConnectProjectId,
        chains: ['eip155:' + NET.chainId],
        themeMode: wcTheme(),
      });
      instance.subscribeModal(function (s) {
        if (s.open) {
          wc.opened = true;
          return;
        }
        /* the first event arrives before the dialog is shown, only a close
           after an open one means the visitor walked away */
        if (!wc.opened) return;
        wc.opened = false;
        if (wc.onClose) wc.onClose();
      });
      wc.modal = instance;
      return instance;
    }).catch(function (err) {
      wc.modalLoading = null;
      throw err;
    });
    return wc.modalLoading;
  }

  function wcShowModal(uri) {
    wcCreateModal().then(function (instance) {
      instance.openModal({ uri: uri });
    }).catch(function () {
      /* the dialog could not be drawn, release the pending request */
      if (wc.onClose) wc.onClose();
    });
  }

  function wcHideModal() {
    wc.onClose = null;
    wc.opened = false;
    if (!wc.modal) return;
    try { wc.modal.closeModal(); } catch (e) {
    }
  }

  /* a session saved by a previous visit is picked up without a prompt, a new
     one starts the pairing flow */
  function walletConnectSession(options) {
    var silent = !!(options && options.silent);
    if (wc.connecting) return wc.connecting;
    wc.connecting = walletConnectProvider().then(function (provider) {
      if (provider.session) return provider;
      if (silent) return null;
      var finished = false;
      var cancelReject = null;
      var cancelled = new Promise(function (_, reject) { cancelReject = reject; });
      wc.onClose = function () {
        if (finished) return;
        finished = true;
        wcHideModal();
        var stop = new Error('The pairing was closed in your wallet, try again when you are ready');
        stop.code = 'PAIRING_CANCELLED';
        /* closing the dialog cancels the request, the pending call is released
           here instead of waiting for an approval that never comes */
        if (cancelReject) cancelReject(stop);
        try { provider.disconnect(); } catch (e) {
        }
      };
      var connecting = provider.connect();
      /* the wallet can still settle this after the visitor walked away */
      connecting.catch(function () {
      });
      return Promise.race([connecting, cancelled]).then(function () {
        finished = true;
        wcHideModal();
        return provider;
      }, function (err) {
        finished = true;
        wcHideModal();
        if (err && err.code === 'PAIRING_CANCELLED') throw err;
        var reason = String((err && (err.message || err.reason)) || '');
        if (/dialog is not available|could not be loaded|failed to fetch/i.test(reason)) {
          throw new Error('The wallet dialog could not be opened, check your connection and try again');
        }
        if (/reject|denied|reset|cancel/i.test(reason)) {
          throw new Error('The pairing was closed in your wallet, try again when you are ready');
        }
        throw new Error('WalletConnect could not finish the pairing, check your connection and scan the code again');
      });
    }).then(function (provider) {
      wc.connecting = null;
      return provider;
    }, function (err) {
      wc.connecting = null;
      throw err;
    });
    return wc.connecting;
  }

  function restoreWalletConnect() {
    if (!wcEnabled() || !wcFlagOn()) return Promise.resolve(null);
    return walletConnectSession({ silent: true }).then(function (provider) {
      if (!provider) return null;
      return withTimeout(provider.request({ method: 'eth_chainId' }), 8000, 'chainId timeout').then(function (cid) {
        return provider.request({ method: 'eth_accounts' }).then(function (accs) {
          if (!accs || !accs.length) return null;
          state.raw = provider;
          state.provider = new ethers.BrowserProvider(provider, 'any');
          state.address = accs[0];
          state.chainId = Number(cid);
          state.walletConnect = true;
          bindEvents(provider);
          return state;
        });
      });
    }).catch(function () { return null; });
  }

  function walletConnectOption() {
    return {
      uuid: 'walletconnect',
      name: 'WalletConnect',
      icon: WC_ICON,
      provider: null,
      kind: 'walletconnect',
    };
  }

  function connect(walletEntry) {
    var raw = walletEntry ? walletEntry.provider : (anyProvider()[0] && anyProvider()[0].provider);
    if (!raw) {
      U.toast('No wallet detected in this browser', 'err');
      return Promise.reject(new Error('no wallet'));
    }
    state.raw = raw;
    state.provider = new ethers.BrowserProvider(raw, 'any');
    var walletConnect = !!(walletEntry && walletEntry.kind === 'walletconnect');
    var p = state.provider.send('eth_requestAccounts', []).then(function (accs) {
      state.address = accs[0];
      /* a WalletConnect session belongs to the wallet app, the network there is
         handled by the wallet itself and the pairing already names the Zenith
         testnet, so an unfinished network step never blocks the login */
      if (walletConnect) return ensureChain().catch(function () { return true; });
      return ensureChain();
    }).then(function () {
      return state.provider.getNetwork();
    }).then(function (net) {
      state.chainId = Number(net.chainId);
      return state;
    });
    return withTimeout(p, 60000, 'The wallet did not respond. The approval window may be hidden. Click your wallet icon in the browser toolbar (the request often waits there), check for a blocked popup icon in the address bar, then reload the page and try again');
  }

  function trySilentReconnect() {
    return restoreWalletConnect().then(function (restored) {
      if (restored) return restored;
      return tryInjectedReconnect();
    });
  }

  function tryInjectedReconnect() {
    var entries = anyProvider();
    if (!entries.length) return Promise.resolve(null);
    var raw = entries[0].provider;
    return withTimeout(raw.request({ method: 'eth_accounts' }), 5000, 'silent reconnect timeout').then(function (accs) {
      if (!accs || !accs.length) return null;
      state.raw = raw;
      state.provider = new ethers.BrowserProvider(raw, 'any');
      state.address = accs[0];
      return withTimeout(raw.request({ method: 'eth_chainId' }), 5000, 'chainId timeout').then(function (cid) {
        state.chainId = Number(cid);
        bindEvents(raw);
        return state;
      });
    }).catch(function () { return null; });
  }

  function chainParams() {
    return {
      chainId: NET.chainIdHex,
      chainName: NET.name,
      nativeCurrency: NET.native,
      rpcUrls: [NET.rpcUrl],
      blockExplorerUrls: [NET.explorerUrl],
    };
  }

  function userRejected(err) {
    return !!err && (err.code === 4001 || err.code === 'ACTION_REJECTED' || /user rejected|user denied/i.test(String(err.message || '')));
  }

  function switchNetwork(raw) {
    return raw.request({
      method: 'wallet_switchEthereumChain',
      params: [{ chainId: NET.chainIdHex }],
    });
  }

  /* The network is switched first: a wallet that already holds the Zenith
     testnet switches without any other prompt. Only a wallet that answers it
     does not know the chain gets wallet_addEthereumChain, and a wallet that
     takes the network is on it even when the session needs one more switch
     request to say so. This is the order the Zenith Kit app uses. */
  function ensureChain() {
    var raw = state.raw;
    return withTimeout(raw.request({ method: 'eth_chainId' }), 8000, 'chainId timeout').then(function (cid) {
      if (Number(cid) === NET.chainId) return true;
      return switchNetwork(raw).then(function () {
        return true;
      }).catch(function (err) {
        if (userRejected(err)) throw err;
        return raw.request({
          method: 'wallet_addEthereumChain',
          params: [chainParams()],
        }).then(function () {
          /* the network is in the wallet now, the session follows it */
          return switchNetwork(raw).then(function () { return true; }, function () { return true; });
        }).catch(function (addErr) {
          if (userRejected(addErr)) throw addErr;
          /* a wallet that stored the network through its own settings answers
             the second switch, one last try covers that case */
          return switchNetwork(raw).then(function () { return true; }, function () { throw addErr; });
        });
      });
    });
  }

  /* The header control offers the testnet to the wallet that is in use. The
     whole network definition travels in one wallet_addEthereumChain request, so
     a wallet that never saw the Zenith testnet adds it in the same prompt. */
  function networkProvider() {
    if (state.raw) return state.raw;
    var list = anyProvider();
    return list.length ? list[0].provider : null;
  }

  function chainIsZenith(raw) {
    return withTimeout(raw.request({ method: 'eth_chainId' }), 8000, 'chainId timeout').then(function (cid) {
      return Number(cid) === NET.chainId;
    }, function () {
      return false;
    });
  }

  /* A WalletConnect answer travels to a wallet app and back: a wallet that
     never answers must not leave the button waiting, and the chain question is
     answered from the session instead of the wallet, so the network is offered
     to the wallet straight away and the wallet itself decides. The extension
     path keeps the order used everywhere else: a wallet already on the network
     is left alone, every other wallet gets the network first. */
  function addNetwork() {
    var raw = networkProvider();
    if (!raw || typeof raw.request !== 'function') {
      return Promise.reject(new Error('Connect a wallet first, then add ' + NET.name + ' to it'));
    }
    var fromWalletConnect = !!(state.walletConnect && wc.provider && raw === wc.provider);

    function send() {
      return withTimeout(
        raw.request({ method: 'wallet_addEthereumChain', params: [chainParams()] }),
        fromWalletConnect ? 45000 : 30000,
        'The wallet did not answer in time'
      );
    }

    function settle() {
      /* most wallets switch while adding, the request is repeated for the ones
         that only store the network, and a wallet that got this far holds the
         network either way */
      return withTimeout(switchNetwork(raw), 20000, 'switch timeout').then(function () {
        return 'added';
      }, function () {
        return 'added';
      });
    }

    function help() {
      return showNetworkHelp(raw).then(function (added) {
        if (added) return 'added';
        throw new Error('Add the ' + NET.name + ' network in your wallet, the details are on screen');
      });
    }

    if (fromWalletConnect) {
      return send().then(settle, function (err) {
        if (userRejected(err)) throw new Error('Approve adding ' + NET.name + ' in your wallet to continue');
        return help();
      });
    }

    return chainIsZenith(raw).then(function (onChain) {
      if (onChain) return 'present';
      return send().then(settle, function (err) {
        if (userRejected(err)) throw new Error('Approve adding ' + NET.name + ' in your wallet to continue');
        /* a wallet that stored the network but stayed on its old chain answers
           this switch, one last try covers that case before the values */
        return withTimeout(switchNetwork(raw), 20000, 'switch timeout').then(function () {
          return chainIsZenith(raw).then(function (ok) {
            return ok ? 'switched' : help();
          });
        }, function () {
          return help();
        });
      });
    });
  }

  /* The exact values on screen with a button that sends the request again, so a
     wallet that refused the automatic prompt still takes the network from this
     page. Resolves true when the network reaches the wallet. */
  function showNetworkHelp(raw) {
    return new Promise(function (resolve) {
      var settled = false;
      var backdrop = document.createElement('div');
      backdrop.className = 'modal-backdrop';
      var modal = document.createElement('div');
      modal.className = 'modal';
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-modal', 'true');
      modal.setAttribute('aria-label', 'Add the network in your wallet');

      var head = document.createElement('div');
      head.className = 'modal-head';
      var title = document.createElement('h2');
      title.textContent = 'Add the network in your wallet';
      var close = document.createElement('button');
      close.type = 'button';
      close.className = 'icon-btn';
      close.setAttribute('aria-label', 'Close');
      close.textContent = '×';
      head.appendChild(title);
      head.appendChild(close);

      var sub = document.createElement('p');
      sub.className = 'modal-sub';
      sub.textContent = 'Your wallet did not accept the network automatically. Add it with these values, then connect again.';

      var rows = [
        ['Network name', NET.name],
        ['RPC URL', NET.rpcUrl],
        ['Chain ID', String(NET.chainId)],
        ['Currency symbol', NET.native.symbol],
        ['Block explorer URL', NET.explorerUrl],
      ];
      var form = document.createElement('div');
      rows.forEach(function (row) {
        var field = document.createElement('div');
        field.className = 'field';
        field.style.marginBottom = 'var(--space-3)';
        var label = document.createElement('label');
        label.textContent = row[0];
        var input = document.createElement('input');
        input.className = 'input mono';
        input.type = 'text';
        input.readOnly = true;
        input.value = row[1];
        field.appendChild(label);
        field.appendChild(input);
        form.appendChild(field);
      });

      var action = document.createElement('button');
      action.type = 'button';
      action.className = 'btn primary small wide';
      action.style.marginBottom = 'var(--space-2)';
      action.textContent = 'Add network to wallet';
      action.addEventListener('click', function () {
        action.disabled = true;
        action.textContent = 'Waiting for your wallet…';
        withTimeout(
          raw.request({ method: 'wallet_addEthereumChain', params: [chainParams()] }),
          45000,
          'The wallet did not answer in time'
        ).then(function () {
          finish(true);
        }, function () {
          /* a wallet that stored the network but stayed on another chain still
             answers a switch, so one more try is given before the values */
          withTimeout(switchNetwork(raw), 20000, 'switch timeout').then(function () {
            return chainIsZenith(raw);
          }, function () {
            return false;
          }).then(function (ok) {
            if (ok) {
              finish(true);
              return;
            }
            action.disabled = false;
            action.textContent = 'Add network to wallet';
            sub.textContent = 'Your wallet did not accept the network. Add it with these values in the wallet settings, then connect again.';
          });
        });
      });

      var copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'btn ghost small wide';
      copy.textContent = 'Copy network details';
      copy.addEventListener('click', function () {
        var text = rows.map(function (row) { return row[0] + ': ' + row[1]; }).join('\n');
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(function () {
            copy.textContent = 'Copied';
            setTimeout(function () { copy.textContent = 'Copy network details'; }, 1600);
          }, function () {});
        }
      });

      function finish(value) {
        if (settled) return;
        settled = true;
        backdrop.remove();
        resolve(value);
      }

      close.addEventListener('click', function () { finish(false); });
      backdrop.addEventListener('click', function (e) {
        if (e.target === backdrop) finish(false);
      });

      modal.appendChild(head);
      modal.appendChild(sub);
      modal.appendChild(form);
      modal.appendChild(action);
      modal.appendChild(copy);
      backdrop.appendChild(modal);
      document.body.appendChild(backdrop);
      close.focus();
    });
  }

  function bindEvents(raw) {
    if (!raw || typeof raw.on !== 'function') return;
    raw.on('accountsChanged', function (accs) {
      if (!accs || !accs.length) {
        disconnect();
      } else if (accs[0] !== state.address) {
        state.address = accs[0];
        if (typeof window.ON_WALLET_CHANGE === 'function') window.ON_WALLET_CHANGE();
      }
    });
    raw.on('chainChanged', function (cid) {
      state.chainId = Number(cid);
      if (typeof window.ON_WALLET_CHANGE === 'function') window.ON_WALLET_CHANGE();
    });
  }

  function disconnect() {
    var fromWalletConnect = state.walletConnect;
    state.address = null;
    state.chainId = null;
    state.provider = null;
    state.raw = null;
    state.walletConnect = false;
    setWcFlag(false);
    /* an open session outlives the page, so it is closed on purpose here */
    if (fromWalletConnect && wc.provider) {
      var ending = wc.provider;
      /* the session is closed and dropped from memory, the next connection
         starts a fresh pairing with whichever wallet the visitor picks */
      wc.provider = null;
      wc.loading = null;
      try { ending.disconnect(); } catch (e) {
      }
    }
    if (typeof window.ON_WALLET_CHANGE === 'function') window.ON_WALLET_CHANGE();
  }

  function optionRow(w) {
    var li = document.createElement('li');
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'wallet-option';
    btn.setAttribute('data-testid', 'wallet-option-' + w.name.toLowerCase().replace(/\s+/g, '-'));
    btn.innerHTML =
      '<span class="w-icon">' + (w.icon ? '<img src="' + w.icon + '" alt="" />' :
        '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="6" width="20" height="14" rx="3"/><path d="M2 10h20M17 15h.01"/></svg>') + '</span>' +
      '<span>' + w.name + '<span class="w-sub">' +
        (w.kind === 'walletconnect' ? 'Any phone or desktop wallet' : 'EVM wallet') + '</span></span>';
    btn.addEventListener('click', function () {
      closePicker();
      setLoadingConnect(true);
      var opening;
      if (w.kind === 'walletconnect') {
        opening = walletConnectSession().then(function (provider) {
          return connect({ provider: provider, kind: 'walletconnect' }).then(function (s) {
            state.walletConnect = true;
            setWcFlag(true);
            bindEvents(provider);
            return s;
          }, function (err) {
            state.walletConnect = false;
            throw err;
          });
        });
      } else {
        opening = connect(w).then(function (s) {
          bindEvents(w.provider);
          return s;
        });
      }
      opening.then(function () {
        setLoadingConnect(false);
        if (typeof window.ON_WALLET_CHANGE === 'function') window.ON_WALLET_CHANGE();
        U.toast('Wallet connected');
      }).catch(function (err) {
        setLoadingConnect(false);
        var msg = err && (err.code === 'ACTION_REJECTED' || err.code === 4001)
          ? 'Connection rejected in wallet'
          : err && (err.code === 'WALLET_TIMEOUT' || err.code === 'PAIRING_CANCELLED')
            ? err.message
            : 'Could not connect: ' + String(err.shortMessage || err.message || err).slice(0, 120);
        U.toast(msg, 'err');
        if (typeof window.ON_WALLET_CHANGE === 'function') window.ON_WALLET_CHANGE();
      });
    });
    li.appendChild(btn);
    return li;
  }

  /* the visitor may want to leave at any time, so ending the session is one
     click away instead of being buried in a single page */
  function disconnectRow() {
    var li = document.createElement('li');
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'wallet-option danger';
    btn.setAttribute('data-testid', 'wallet-disconnect');
    btn.innerHTML =
      '<span class="w-icon"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18.36 6.64a9 9 0 1 1-12.73 0M12 2v10"/></svg></span>' +
      '<span>Disconnect<span class="w-sub">' +
        (state.address ? U.shortAddr(state.address) + ' · ' : '') +
        'End this session on this device</span></span>';
    btn.addEventListener('click', function () {
      closePicker();
      disconnect();
      U.toast('Wallet disconnected');
    });
    li.appendChild(btn);
    return li;
  }

  function openPicker() {
    var modal = document.getElementById('wallet-modal');
    var list = document.getElementById('wallet-list');
    var entries = anyProvider();
    list.innerHTML = '';
    if (state.address) list.appendChild(disconnectRow());
    /* the standard connector comes first so a phone, or a desktop without an
       extension, always has a way through */
    if (wcEnabled()) list.appendChild(optionRow(walletConnectOption()));
    entries.forEach(function (w) {
      list.appendChild(optionRow(w));
    });
    if (!entries.length) {
      var note = document.createElement('li');
      note.className = 'empty';
      note.textContent = IS_FRAMED
        ? 'Browser extensions cannot connect inside an embedded preview. WalletConnect works here: pick it and scan the code with any wallet app'
        : 'No browser wallet detected here. WalletConnect works with any wallet app on your phone or desktop';
      list.appendChild(note);
    }
    modal.classList.remove('hidden');
    document.getElementById('wallet-modal-close').focus();
  }

  function closePicker() {
    document.getElementById('wallet-modal').classList.add('hidden');
  }

  function setLoadingConnect(on) {
    var btn = document.getElementById('connect-btn');
    btn.classList.toggle('loading', !!on);
    btn.disabled = !!on;
  }

  function bindUi() {
    document.getElementById('connect-btn').addEventListener('click', openPicker);
    document.getElementById('wallet-modal-close').addEventListener('click', closePicker);
    document.getElementById('wallet-modal').addEventListener('click', function (e) {
      if (e.target === document.getElementById('wallet-modal')) closePicker();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') closePicker();
    });
  }

  function getZthBalance(address) {
    return readProvider().getBalance(address);
  }
  function getWccBalance(address) {
    var wcc = new ethers.Contract(
      NET.tokens.WCC.address,
      ['function balanceOf(address) view returns (uint256)'],
      readProvider()
    );
    return wcc.balanceOf(address);
  }

  function init() {
    state.wallets = discoverWallets();
    bindUi();
    /* the notice only speaks for browser extensions. The standard connector
       reaches a wallet from any device, so it is not a dead end here */
    if (!anyProvider().length && !wcEnabled()) {
      document.getElementById('wallet-warning').classList.remove('hidden');
    } else {
      document.getElementById('wallet-warning').classList.add('hidden');
    }
    return initPublicRpc();
  }

  window.WALLET = {
    state: state,
    init: init,
    connect: connect,
    trySilentReconnect: trySilentReconnect,
    disconnect: disconnect,
    readProvider: readProvider,
    getZthBalance: getZthBalance,
    getWccBalance: getWccBalance,
    anyProvider: anyProvider,
    addNetwork: addNetwork,
  };
})();
