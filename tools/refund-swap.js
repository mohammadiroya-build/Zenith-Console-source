const fs = require('fs');
const path = require('path');
const { Wallet, JsonRpcProvider, ContractFactory, formatEther } = require('ethers');

const RPC = 'https://rpc.testnet.zenith.network/';
const KEY = process.env.ZENITH_DEPLOY_KEY;
const arts = JSON.parse(fs.readFileSync(path.join(__dirname, 'artifacts.json'), 'utf8'));
const p = new JsonRpcProvider(RPC, undefined, { staticNetwork: true });
const w = new Wallet(KEY, p);
const SWAP = '0x9Ee4F6600CE7fd41767904A415C51E64C26c17bC';
const ROYA = '0x6c4C757d9636481E2aa5ce57012aACB4a35e37E7';
const ROYA2 = '0x057FA4CA183C228A93944fAe7D0b67e920024a42';
const swap = new ContractFactory(arts.RoyaSwap.abi, '0x', w).attach(SWAP);
const roya = new ContractFactory(arts.RoyaToken.abi, '0x', w).attach(ROYA);
const roya2 = new ContractFactory(arts.RoyaToken.abi, '0x', w).attach(ROYA2);
const GAS = { gasPrice: 900000000000n, gasLimit: 120000 };

function rpc(method, params) {
  return fetch(RPC, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
    .then((r) => r.json()).then((r) => { if (r.error) throw new Error(method + ': ' + r.error.message); return r.result; });
}
async function waitTx(hash) {
  for (let i = 0; i < 40; i++) {
    const rc = await rpc('eth_getTransactionReceipt', [hash]);
    if (rc) return rc;
    await new Promise((r) => setTimeout(r, 4000));
  }
  throw new Error('timeout waiting for ' + hash);
}
async function sendSeq(label, txPromise) {
  const tx = await txPromise;
  console.log(label, 'sent', tx.hash);
  const rc = await waitTx(tx.hash);
  console.log(label, rc.status === '0x1' ? 'MINED block ' + parseInt(rc.blockNumber, 16) : 'REVERTED');
}

(async () => {
  const sBal = await p.getBalance(SWAP);
  const sRoya = await roya.balanceOf(SWAP);
  const sRoya2 = await roya2.balanceOf(SWAP);
  console.log('swap holds:', formatEther(sBal), 'ZTH,', formatEther(sRoya), 'ROYA,', formatEther(sRoya2), 'ROYA2');
  let nonce = await p.getTransactionCount(w.address, 'latest');
  console.log('starting at nonce', nonce);
  await sendSeq('withdrawZth ' + formatEther(sBal), swap.withdrawZth(w.address, sBal, { ...GAS, nonce: nonce++ }));
  await sendSeq('withdraw ROYA ' + formatEther(sRoya), swap.withdrawToken(ROYA, w.address, sRoya, { ...GAS, nonce: nonce++ }));
  await sendSeq('withdraw ROYA2 ' + formatEther(sRoya2), swap.withdrawToken(ROYA2, w.address, sRoya2, { ...GAS, nonce: nonce++ }));
  console.log('AFTER: swap contract', formatEther(await p.getBalance(SWAP)), 'ZTH +', formatEther(await roya.balanceOf(SWAP)), 'ROYA +', formatEther(await roya2.balanceOf(SWAP)), 'ROYA2');
  console.log('WALLET now', formatEther(await p.getBalance(w.address)), 'ZTH |', formatEther(await roya.balanceOf(w.address)), 'ROYA |', formatEther(await roya2.balanceOf(w.address)), 'ROYA2');
  console.log('DONE');
})().catch((e) => { console.error('FAILED:', e.shortMessage || e.message); process.exit(1); });
