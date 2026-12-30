const fs = require('fs');
const path = require('path');
const { Wallet, JsonRpcProvider, ContractFactory, formatEther, parseEther } = require('ethers');

const RPC = process.env.ZENITH_RPC || 'https://rpc.testnet.zenith.network/';
const KEY = process.env.ZENITH_DEPLOY_KEY;
const POOLS = {
  ROYA: '0x97F41635cB2EbAbC3D203A0910BF62F18795eE5B',
  ROYA2: '0x496f23aA56e93f808802983A49C5a376e35f63B1',
};
const WTTA = '0x12a62529C83CfcDD6650B4CcE477D98Cc9945D66';
const LEGACY_TX = '0x010d334f5935fab80119bdb6218d1a67367b2cdea132d426e4c5d427e767bcba';
const GAS_PRICE = parseEther('0.00000065');
const FEE_CAP = parseEther('0.95');

if (!KEY) {
  console.error('Set ZENITH_DEPLOY_KEY');
  process.exit(1);
}

const arts = JSON.parse(fs.readFileSync(path.join(__dirname, 'artifacts.json'), 'utf8'));
const provider = new JsonRpcProvider(RPC, undefined, { staticNetwork: true });
const wallet = new Wallet(KEY, provider);

function save(state) {
  fs.writeFileSync(path.join(__dirname, 'roya-setup.json'), JSON.stringify(state, null, 2));
}
function load() {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'roya-setup.json'), 'utf8')); } catch (e) { return {}; }
}
async function nonce() {
  const r = await fetch(RPC, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getTransactionCount', params: [wallet.address, 'latest'] }),
  }).then((x) => x.json());
  return parseInt(r.result, 16);
}
async function send(label, p) {
  const tx = await p;
  console.log(label, 'sent', tx.hash);
  const rc = await tx.wait();
  console.log(label, 'confirmed in block', rc.blockNumber);
  return rc;
}
async function deploy(name, state) {
  const a = arts[name];
  const f = new ContractFactory(a.abi, a.bytecode, wallet);
  const tx = await f.getDeployTransaction();
  const est = await provider.estimateGas({ from: wallet.address, data: tx.data });
  const gasLimit = (est * 12n) / 10n;
  let gasPrice = GAS_PRICE;
  if (gasLimit * gasPrice > FEE_CAP) gasPrice = FEE_CAP / gasLimit;
  const c = await f.deploy({ gasPrice, gasLimit, nonce: await nonce() });
  await send('deploy ' + name, c.deploymentTransaction());
  const addr = await c.getAddress();
  if ((await provider.getCode(addr)).length <= 2) throw new Error(name + ' has no code on chain');
  state[name] = addr;
  save(state);
  return new ContractFactory(a.abi, '0x', wallet).attach(addr);
}
const attach = (name, addr) => new ContractFactory(arts[name].abi, '0x', wallet).attach(addr);
const call = (c, method, args) => send(method, c[method](...args, { gasPrice: GAS_PRICE, gasLimit: 150000 }));

(async () => {
  const state = load();
  console.log('deployer', wallet.address, 'balance', formatEther(await provider.getBalance(wallet.address)), 'ZTH');
  console.log('chain head', await provider.getBlockNumber());

  let gifts;
  if (state.RoyaGifts) {
    gifts = attach('RoyaGifts', state.RoyaGifts);
  } else {
    const rc = await provider.getTransactionReceipt(LEGACY_TX).catch(() => null);
    const pending = await provider.getTransaction(LEGACY_TX).catch(() => null);
    if (rc && rc.status === 1 && rc.contractAddress) {
      state.RoyaGifts = rc.contractAddress;
      save(state);
      gifts = attach('RoyaGifts', rc.contractAddress);
      console.log('using RoyaGifts from the queued deploy tx', rc.contractAddress);
    } else if (pending) {
      console.log('the queued deploy tx is still pending, run this again once it resolves');
      return;
    } else {
      gifts = await deploy('RoyaGifts', state);
    }
  }

  const swap = state.RoyaSwap ? attach('RoyaSwap', state.RoyaSwap) : await deploy('RoyaSwap', state);
  const claim = state.RoyaDailyClaim ? attach('RoyaDailyClaim', state.RoyaDailyClaim) : await deploy('RoyaDailyClaim', state);

  for (const [sym, poolAddr] of Object.entries(POOLS)) {
    const token = sym === 'ROYA' ? '0x6c4C757d9636481E2aa5ce57012aACB4a35e37E7' : '0x057FA4CA183C228A93944fAe7D0b67e920024a42';
    if ((await swap.rateOf(token)) > 0n) continue;
    const pool = attach('RoyaPool', poolAddr);
    const r = await pool.getReserves();
    const rate = (BigInt(r[1]) * 10n ** 18n) / BigInt(r[0]);
    await call(swap, 'setRate', [token, rate]);
    console.log(sym, 'rate set to', rate.toString(), 'base units per 1 ZTH');
  }
  if ((await swap.rateOf(WTTA)) === 0n) {
    await call(swap, 'setRate', [WTTA, 10n ** 10n]);
    console.log('WTTA rate set to 1:1');
  }

  const claimBal = await provider.getBalance(claim.target);
  if (claimBal < parseEther('25')) {
    await send('fund claim pool', wallet.sendTransaction({ to: claim.target, value: parseEther('25') - claimBal, gasPrice: GAS_PRICE, gasLimit: 30000 }));
  }
  const swapBal = await provider.getBalance(swap.target);
  if (swapBal < parseEther('15')) {
    await send('fund swap ZTH', wallet.sendTransaction({ to: swap.target, value: parseEther('15') - swapBal, gasPrice: GAS_PRICE, gasLimit: 30000 }));
  }

  const inventory = [
    ['0x6c4C757d9636481E2aa5ce57012aACB4a35e37E7', parseEther('50000')],
    ['0x057FA4CA183C228A93944fAe7D0b67e920024a42', parseEther('10000')],
  ];
  for (const [token, amount] of inventory) {
    const tok = attach('RoyaToken', token);
    const have = await tok.balanceOf(swap.target);
    if (have >= amount) continue;
    const held = await tok.balanceOf(wallet.address);
    const give = held >= amount - have ? amount - have : held;
    if (give <= 0n) continue;
    await send('swap inventory ' + token, tok.transfer(swap.target, give, { gasPrice: GAS_PRICE, gasLimit: 100000 }));
  }

  console.log('claim pool', formatEther(await provider.getBalance(claim.target)), 'ZTH');
  console.log('swap pool', formatEther(await provider.getBalance(swap.target)), 'ZTH');
  console.log('deployer left', formatEther(await provider.getBalance(wallet.address)), 'ZTH');
  console.log('addresses', JSON.stringify(state));
  console.log('fill these into app/js/config.js as DEPLOYED.gifts, DEPLOYED.swap and DEPLOYED.dailyClaim');
})().catch((e) => { console.error('FAILED:', e.shortMessage || e.message); process.exit(1); });
