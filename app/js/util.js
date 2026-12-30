(function () {
  'use strict';

  var NET = window.ZENITH.NETWORK;

  function fmtAmount(wei, decimals) {
    if (wei == null) return '…';
    try {
      return ethers.formatUnits(wei, decimals);
    } catch (e) {
      return String(wei);
    }
  }
  function fmtUsdLike(wei, decimals) {
    var s = fmtAmount(wei, decimals);
    if (s.indexOf('.') === -1) return s;
    var parts = s.split('.');
    var frac = parts[1].slice(0, 6);
    return parts[0] + '.' + frac;
  }
  function shortAddr(a) {
    if (!a) return '…';
    return a.slice(0, 6) + '…' + a.slice(-4);
  }
  function explorerUrl(kind, value) {
    return NET.explorerUrl + kind + '/' + value;
  }
  function timeAgo(ts) {
    var s = Math.floor((Date.now() - ts) / 1000);
    if (s < 60) return s + 's ago';
    if (s < 3600) return Math.floor(s / 60) + 'm ago';
    if (s < 86400) return Math.floor(s / 3600) + 'h ago';
    return Math.floor(s / 86400) + 'd ago';
  }

  var LISTENERS = {};
  function onEvent(name, cb) { (LISTENERS[name] = LISTENERS[name] || []).push(cb); }
  function emitEvent(name) { (LISTENERS[name] || []).forEach(function (cb) { try { cb(); } catch (e) {} }); }

  var MEM = {};
  function lsGet(key) { return key in MEM ? MEM[key] : null; }
  function lsSet(key, v) { MEM[key] = v; }

  var toastBox = null;
  function toast(message, kind) {
    if (!toastBox) toastBox = document.getElementById('toasts');
    if (!toastBox) return;
    var el = document.createElement('div');
    el.className = 'toast' + (kind === 'err' ? ' err' : '');
    el.innerHTML =
      '<span class="t-icon">' + (kind === 'err'
        ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/></svg>'
        : '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><path d="m9 11 3 3L22 4"/></svg>') + '</span>' +
      '<span></span>';
    el.lastChild.textContent = message;
    toastBox.appendChild(el);
    setTimeout(function () { el.remove(); }, 4600);
  }

  var ACTIVITY_KEY = 'zenith-console.activity.v1';

  function loadActivity() {
    try { return JSON.parse(lsGet(ACTIVITY_KEY)) || []; } catch (e) { return []; }
  }
  function saveActivity(list) {
    lsSet(ACTIVITY_KEY, JSON.stringify(list.slice(0, 30)));
  }
  function addActivity(entry) {
    var list = loadActivity();
    list.unshift(entry);
    saveActivity(list);
    return entry;
  }
  function updateActivity(id, patch) {
    var list = loadActivity();
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === id) { Object.assign(list[i], patch); break; }
    }
    saveActivity(list);
  }

  function trackTx(label, txPromise, onDone) {
    var id = 'tx-' + Date.now() + '-' + Math.floor(Math.random() * 1e6);
    addActivity({ id: id, label: label, state: 'pending-approval', ts: Date.now(), hash: null });
    txPromise.then(function (tx) {
      updateActivity(id, { state: 'submitted', hash: tx.hash });
      if (typeof window.REFRESH_ACTIVITY === 'function') window.REFRESH_ACTIVITY();
      var provider = window.WALLET.readProvider();
      var deadline = Date.now() + 15 * 60 * 1000;
      var finishUnknown = function (reason) {
        updateActivity(id, { state: 'unknown', error: reason });
        if (typeof window.REFRESH_ACTIVITY === 'function') window.REFRESH_ACTIVITY();
        toast('Outcome unknown; transaction may still confirm. Check the explorer link', 'warn');
        var e = new Error('transaction outcome unknown: ' + reason);
        e.unknownOutcome = true;
        if (onDone) onDone(e);
      };
      (function poll() {
        provider.getTransactionReceipt(tx.hash).then(function (rc) {
          if (rc) {
            var ok = rc.status === 1;
            updateActivity(id, { state: ok ? 'confirmed' : 'failed', block: rc.blockNumber });
            if (typeof window.REFRESH_ACTIVITY === 'function') window.REFRESH_ACTIVITY();
            if (onDone) onDone(ok ? null : new Error('Transaction reverted'), rc, tx);
          } else if (Date.now() > deadline) {
            finishUnknown('receipt not confirmed within 15 minutes');
          } else {
            setTimeout(poll, 5000);
          }
        }).catch(function () {
          if (Date.now() > deadline) finishUnknown('receipt polling failed');
          else setTimeout(poll, 8000);
        });
      })();
    }).catch(function (err) {
      var rejected = err && (err.code === 'ACTION_REJECTED' || (err.info && err.info.error && err.info.error.code === 4001) || (err.code === 4001));
      updateActivity(id, { state: rejected ? 'rejected' : 'failed', error: rejected ? 'Rejected in wallet' : String(err.shortMessage || err.message || err).slice(0, 160) });
      if (typeof window.REFRESH_ACTIVITY === 'function') window.REFRESH_ACTIVITY();
      toast(rejected ? 'Request rejected in wallet' : 'Transaction failed; see activity for details', 'err');
      if (onDone) onDone(err);
    });
    return id;
  }

  function trackTxP(label, txPromise) {
    return new Promise(function (resolve, reject) {
      trackTx(label, txPromise, function (err, receipt) {
        if (err) reject(err); else resolve(receipt);
      });
    });
  }

  function stateBadge(state) {
    var map = {
      'pending-approval': ['pending', 'Awaiting approval'],
      submitted: ['submitted', 'Submitted'],
      confirmed: ['ok', 'Confirmed'],
      failed: ['fail', 'Failed'],
      rejected: ['unknown', 'Rejected'],
      unknown: ['unknown', 'Unknown; check explorer'],
    };
    var m = map[state] || ['neutral', state];
    return '<span class="badge ' + m[0] + '">' + m[1] + '</span>';
  }

  function stateBadgeEl(state) {
    var m = stateBadge(state);
    var match = /class="badge ([a-z]+)">([^<]*)</.exec(m);
    return el('span', { class: 'badge ' + (match ? match[1] : 'neutral') }, [match ? match[2] : state]);
  }
  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) { if (k === 'class') node.className = attrs[k]; else node.setAttribute(k, attrs[k]); });
    (children || []).forEach(function (c) { node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return node;
  }

  window.UTIL = {
    onEvent: onEvent,
    emitEvent: emitEvent,
    fmtAmount: fmtAmount,
    fmtUsdLike: fmtUsdLike,
    shortAddr: shortAddr,
    explorerUrl: explorerUrl,
    timeAgo: timeAgo,
    lsGet: lsGet,
    lsSet: lsSet,
    toast: toast,
    trackTx: trackTx,
    addActivity: addActivity,
    updateActivity: updateActivity,
    loadActivity: loadActivity,
    stateBadge: stateBadge,
    stateBadgeEl: stateBadgeEl,
    trackTxP: trackTxP,
  };
})();
