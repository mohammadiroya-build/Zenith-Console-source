const assert = require('node:assert/strict');
const hre = require('hardhat');
const { parseEther } = hre.ethers;

const arts = require('../artifacts.json');

function revertsWithString(reason) {
  return (e) => String(e.message).includes(reason);
}
function revertsWith(contract) {
  return (name) => {
    const selector = contract.interface.getError(name).selector;
    return (e) => String(e.message).includes(selector.slice(2));
  };
}

describe('RoyaFactory automated liquidity', function () {
  let factory, swap, tokenImpl, poolImpl, owner, alice, token, pool;

  before(async function () {
    [owner, alice] = await hre.ethers.getSigners();
    tokenImpl = await new hre.ethers.ContractFactory(arts.RoyaToken.abi, arts.RoyaToken.bytecode, owner).deploy();
    await tokenImpl.waitForDeployment();
    poolImpl = await new hre.ethers.ContractFactory(arts.RoyaPool.abi, arts.RoyaPool.bytecode, owner).deploy();
    await poolImpl.waitForDeployment();
    factory = await new hre.ethers.ContractFactory(arts.RoyaFactory.abi, arts.RoyaFactory.bytecode, owner).deploy(
      tokenImpl.target, poolImpl.target
    );
    await factory.waitForDeployment();
    swap = await new hre.ethers.ContractFactory(arts.RoyaSwap.abi, arts.RoyaSwap.bytecode, owner).deploy();
    await swap.waitForDeployment();
    await (await factory.setSwap(swap.target)).wait();
    await (await swap.setFactory(factory.target)).wait();
  });

  it('creates a token from a non owner with fully automated liquidity', async function () {
    const rc = await (await factory.connect(alice).createToken(
      'Auto Test', 'AUT', parseEther('1000000'), 5000, { value: parseEther('2') }
    )).wait();
    const iface = new hre.ethers.Interface(arts.RoyaFactory.abi);
    const log = iface.parseLog(rc.logs.find((l) => { try { return iface.parseLog(l).name === 'TokenCreated'; } catch (e) { return false; } }));
    token = log.args.token;
    pool = log.args.pool;
    const rate = (parseEther('500000') * 10n ** 18n) / parseEther('2');
    assert.equal(await factory.tokenRate(token), rate);
    assert.equal(await factory.tokenRate(token), await swap.rateOf(token));
    const erc = new hre.ethers.Contract(token, arts.RoyaToken.abi, owner);
    assert.equal(await erc.balanceOf(alice.address), parseEther('500000'));
    assert.equal(await erc.balanceOf(swap.target), parseEther('500000'));
    assert.equal(await hre.ethers.provider.getBalance(swap.target), parseEther('2'));
    const poolC = new hre.ethers.Contract(pool, arts.RoyaPool.abi, owner);
    const res = await poolC.getReserves();
    assert.equal(res[0], 0n);
    assert.equal(res[1], 0n);
    assert.equal(await poolC.liquidityOf(alice.address), 0n);
    assert.equal(await poolC.totalLiquidity(), 0n);
    assert.equal(await poolC.liquidityVersion(), 2n);
  });

  it('swaps ZTH for the created token from the automated inventory', async function () {
    const erc = new hre.ethers.Contract(token, arts.RoyaToken.abi, alice);
    const before = await erc.balanceOf(alice.address);
    const rate = await swap.rateOf(token);
    const out = (parseEther('0.05') * rate) / 10n ** 18n;
    await (await swap.connect(alice).swapExactZthForToken(token, out, { value: parseEther('0.05') })).wait();
    assert.equal(await erc.balanceOf(alice.address), before + out);
  });

  it('swaps the created token for ZTH from the automated liquidity', async function () {
    const erc = new hre.ethers.Contract(token, arts.RoyaToken.abi, alice);
    await (await erc.approve(swap.target, parseEther('1000'))).wait();
    const rate = await swap.rateOf(token);
    const out = (parseEther('1000') * 10n ** 18n) / rate;
    const balBefore = await hre.ethers.provider.getBalance(swap.target);
    await (await swap.connect(alice).swapExactTokenForZth(token, parseEther('1000'), out)).wait();
    assert.equal(balBefore - (await hre.ethers.provider.getBalance(swap.target)), out);
  });

  it('keeps pool shares internal and hidden when liquidity is added manually', async function () {
    const poolC = new hre.ethers.Contract(pool, arts.RoyaPool.abi, alice);
    const erc = new hre.ethers.Contract(token, arts.RoyaToken.abi, alice);
    await (await erc.approve(pool, parseEther('50000'))).wait();
    await (await poolC.addLiquidity(parseEther('50000'), alice.address, { value: parseEther('0.2') })).wait();
    assert.equal((await poolC.liquidityOf(alice.address)) > 0n, true);
    const res = await poolC.getReserves();
    assert.equal(res[0], parseEther('0.2'));
    assert.equal(res[1], parseEther('50000'));
    const deadline = BigInt(Number((await hre.ethers.provider.getBlock('latest')).timestamp) + 3600);
    await (await poolC.removeLiquidity((await poolC.liquidityOf(alice.address)) / 2n, 0n, 0n, deadline)).wait();
    const after = await poolC.getReserves();
    assert.equal(after[0] < parseEther('0.2'), true);
  });

  it('reverts with No rate set for tokens without a rate', async function () {
    const unk = await new hre.ethers.ContractFactory(arts.RoyaToken.abi, arts.RoyaToken.bytecode, owner).deploy();
    await unk.waitForDeployment();
    await unk.initialize('Unknown', 'UNK', parseEther('1000'));
    await (await unk.transfer(swap.target, parseEther('100'))).wait();
    await assert.rejects(
      swap.connect(alice).swapExactZthForToken(unk.target, 0n, { value: parseEther('1') }),
      revertsWithString('No rate set')
    );
    await assert.rejects(
      swap.connect(alice).swapTokenForToken(unk.target, token, parseEther('1'), 0n),
      revertsWithString('No rate set')
    );
  });

  it('reverts with Insufficient ZTH liquidity in contract when the balance is too low', async function () {
    const erc = new hre.ethers.Contract(token, arts.RoyaToken.abi, alice);
    await (await erc.approve(swap.target, parseEther('400000'))).wait();
    const zth = await hre.ethers.provider.getBalance(swap.target);
    await (await swap.withdrawZth(owner.address, zth)).wait();
    await assert.rejects(
      swap.connect(alice).swapExactTokenForZth(token, parseEther('400000'), 0n),
      revertsWithString('Insufficient ZTH liquidity in contract')
    );
    await (await owner.sendTransaction({ to: swap.target, value: zth })).wait();
  });

  it('refuses to overwrite a registered launch rate and blocks strangers', async function () {
    await assert.rejects(
      swap.setTokenRate(token, 1n),
      revertsWith(swap)('RateAlreadySet')
    );
    await assert.rejects(
      swap.connect(alice).setTokenRate(token, 1n),
      revertsWith(swap)('NotFactory')
    );
    assert.equal((await swap.rateOf(token)) > 0n, true);
  });

  it('fails creation when the swap contract is not wired', async function () {
    const bare = await new hre.ethers.ContractFactory(arts.RoyaFactory.abi, arts.RoyaFactory.bytecode, owner).deploy(
      tokenImpl.target, poolImpl.target
    );
    await bare.waitForDeployment();
    await assert.rejects(
      bare.connect(alice).createToken('No Swap', 'NSWP', parseEther('100'), 5000, { value: parseEther('1') }),
      revertsWith(bare)('SwapNotSet')
    );
  });
});
