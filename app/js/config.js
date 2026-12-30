(function () {
  'use strict';

  var RPC_OVERRIDE = (function () {
    try { return new URLSearchParams(location.search).get('rpc'); } catch (e) { return null; }
  })();

  var NETWORK = {
    name: 'Zenith EVM Testnet',
    chainId: 936486,
    chainIdHex: '0xe4a26',
    rpcUrl: RPC_OVERRIDE || 'https://rpc.testnet.zenith.network/',
    explorerUrl: 'https://explorer.testnet.zenith.network/',
    faucetUrl: 'https://explorer.testnet.zenith.network/faucet',
    docsUrl: 'https://docs.zenith.network/zenith-testnet',
    native: { name: 'Zenith token', symbol: 'ZTH', decimals: 18 },
    minGasPriceGwei: 15,
    // Public WalletConnect Cloud project used to relay the pairing. It only
    // identifies this dApp to the relay; it holds no keys and signs nothing.
    walletConnectProjectId: '9d31ae538580666ec64f7a671c5a92c5',
    // CC is Canton Coin on the EVM side: 10 decimals, issued by the Zenith
    // Gateway when Canton Coin moves from Canton to this network
    tokens: {
      WCC: { address: '0x36f625a33186a26e39efcede539aefce5f0ff390', decimals: 10 },
    },
  };

  // Contract addresses for the current Zenith testnet deployment (chain 936486).
  // These are the six contracts deployed for this network generation.
  var DEPLOYED = {
    gifts: '0xD3D9C324B55eC6dF066b11C5002eadEAD0cC354a',
    factory: '0xF9821104f4956e9205c735FBaFFFFEd28686Da95',
    tokenImpl: '0xd001C2daa6681d6FD737F5D5F197885289AEDA06',
    poolImpl: '0xAbD0163A531F7860DCcF6cC22839785D5b0E4C21',
    swap: '0xe57AEA293F0E88806Be9542b05E18E8EFB85ee38',
    dailyClaim: '0x0da61DacABaE1DBE6111020f0fFe17991aa1A196',
    legacyFactories: [],
  };

  // CC faucet of this console, every wallet claims once and the claim lives on chain
  var CC_FAUCET_ADDRESS = '';

  var TOKEN_ALIASES = {};

  // No tokens are hidden in this deployment.
  var HIDDEN_TOKENS = [];

  var GIFT_GAS = {
    budgetZth: '0.15',
  };

  var ADMIN = {
    owner: '0x7a5d72d2B9aA5345802511c4C49EEc8E86826192',
  };

  var MEM = {};
  function lsGet(key) { return key in MEM ? MEM[key] : null; }
  function lsSet(key, value) { MEM[key] = value; }

  var LOCAL_KEY = 'zenith-console.addresses.v1';

  function getAddresses() {
    var out = { gifts: DEPLOYED.gifts, factory: DEPLOYED.factory, swap: DEPLOYED.swap, dailyClaim: DEPLOYED.dailyClaim, legacyFactories: DEPLOYED.legacyFactories };
    try {
      var raw = lsGet(LOCAL_KEY);
      if (raw) {
        var saved = JSON.parse(raw);
        ['gifts', 'factory', 'swap', 'dailyClaim'].forEach(function (k) {
          if (saved[k]) out[k] = saved[k];
        });
      }
    } catch (e) { }
    return out;
  }

  function setLocalAddress(kind, address) {
    var saved = {};
    try {
      var raw = lsGet(LOCAL_KEY);
      if (raw) saved = JSON.parse(raw);
    } catch (e) { }
    saved[kind] = address;
    lsSet(LOCAL_KEY, JSON.stringify(saved));
  }

  function clearLocalAddresses() { delete MEM[LOCAL_KEY]; }

  function exportConfig() {
    var a = getAddresses();
    return JSON.stringify(
      { network: { chainId: NETWORK.chainId }, addresses: a },
      null, 2
    );
  }

  window.ZENITH = {
    NETWORK: NETWORK,
    DEPLOYED: DEPLOYED,
    TOKEN_ALIASES: TOKEN_ALIASES,
    HIDDEN_TOKENS: HIDDEN_TOKENS,
    GIFT_GAS: GIFT_GAS,
    ADMIN: ADMIN,
    CC_FAUCET_ADDRESS: CC_FAUCET_ADDRESS,
    getAddresses: getAddresses,
    setLocalAddress: setLocalAddress,
    clearLocalAddresses: clearLocalAddresses,
    exportConfig: exportConfig,
  };
})();
