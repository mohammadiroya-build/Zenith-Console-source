const assert = require('node:assert/strict');
const hre = require('hardhat');
const { parseEther } = hre.ethers;

const arts = require('../artifacts.json');

function revertsWith(contract) {
  return (name) => {
    const selector = contract.interface.getError(name).selector;
    return (e) => String(e.message).includes(selector.slice(2));
  };
}

describe('RoyaSwap', function () {
  let swap, owner, alice, bob, tokA, tokB;

  before(async function () {
    [owner, alice, bob] = await hre.ethers.getSigners();
    swap = await new hre.ethers.ContractFactory(arts.RoyaSwap.abi, arts.RoyaSwap.bytecode, owner).deploy();
    await swap.waitForDeployment();
    tokA = await new hre.ethers.ContractFactory(arts.RoyaToken.abi, arts.RoyaToken.bytecode, owner).deploy();
    await tokA.initialize('Token A', 'TKA', parseEther('1000000'));
    tokB = await new hre.ethers.ContractFactory(arts.RoyaToken.abi, arts.RoyaToken.bytecode, owner).deploy();
    await tokB.initialize('Token B', 'TKB', parseEther('1000000'));
    await (await swap.setRate(tokA.target, parseEther('25000'))).wait();
    await (await swap.setRate(tokB.target, 20000000000n)).wait();
    await (await tokA.transfer(swap.target, parseEther('200000'))).wait();
    await (await tokB.transfer(swap.target, parseEther('1000'))).wait();
    await (await tokA.transfer(alice.address, parseEther('10000'))).wait();
    await (await owner.sendTransaction({ to: swap.target, value: parseEther('20') })).wait();
  });

  it('only the owner sets rates', async function () {
    await assert.rejects(swap.connect(alice).setRate(tokA.target, 1n), revertsWith(swap)('NotOwner'));
    await assert.rejects(swap.setRate(tokA.target, 0n), revertsWith(swap)('ZeroRate'));
    assert.equal(await swap.rateOf(tokA.target), parseEther('25000'));
  });

  it('swaps ZTH for tokens at the fixed rate', async function () {
    const before = await tokA.balanceOf(alice.address);
    await (await swap.connect(alice).swapExactZthForToken(tokA.target, parseEther('50000'), { value: parseEther('2') })).wait();
    assert.equal(await tokA.balanceOf(alice.address), before + parseEther('50000'));
  });

  it('swaps tokens for ZTH at the fixed rate', async function () {
    await (await tokA.connect(alice).approve(swap.target, parseEther('100'))).wait();
    const swapBefore = await hre.ethers.provider.getBalance(swap.target);
    await (await swap.connect(alice).swapExactTokenForZth(tokA.target, parseEther('100'), 4000000000000000n)).wait();
    assert.equal(swapBefore - (await hre.ethers.provider.getBalance(swap.target)), 4000000000000000n);
  });

  it('swaps token for token through the rate pair', async function () {
    await (await tokA.connect(alice).approve(swap.target, parseEther('50'))).wait();
    const before = await tokB.balanceOf(alice.address);
    await (await swap.connect(alice).swapTokenForToken(tokA.target, tokB.target, parseEther('50'), 40000000n)).wait();
    assert.equal(await tokB.balanceOf(alice.address), before + 40000000n);
  });

  it('reverts when the output inventory is too small', async function () {
    await assert.rejects(
      swap.connect(alice).swapExactZthForToken(tokA.target, 0n, { value: parseEther('50') }),
      revertsWith(swap)('NotEnoughInventory')
    );
  });

  it('reverts for tokens without a rate', async function () {
    const unk = await new hre.ethers.ContractFactory(arts.RoyaToken.abi, arts.RoyaToken.bytecode, owner).deploy();
    await unk.initialize('Unknown', 'UNK', parseEther('1'));
    await (await unk.transfer(swap.target, parseEther('1'))).wait();
    await assert.rejects(
      swap.connect(alice).swapExactZthForToken(unk.target, 0n, { value: parseEther('1') }),
      (e) => String(e.message).includes('No rate set')
    );
  });

  it('reverts when the quoted minimum is not met', async function () {
    await assert.rejects(
      swap.connect(alice).swapExactZthForToken(tokA.target, parseEther('50001'), { value: parseEther('2') }),
      revertsWith(swap)('TooLittleOut')
    );
  });

  it('only the owner withdraws inventory', async function () {
    const zthBefore = await hre.ethers.provider.getBalance(owner.address);
    await (await swap.withdrawZth(owner.address, parseEther('1'))).wait();
    assert.equal(await hre.ethers.provider.getBalance(owner.address) > zthBefore, true);
    await assert.rejects(swap.connect(alice).withdrawZth(alice.address, 1n), revertsWith(swap)('NotOwner'));
  });
});

describe('RoyaDailyClaim', function () {
  let claim, owner, alice, bob;

  before(async function () {
    [owner, alice, bob] = await hre.ethers.getSigners();
    claim = await new hre.ethers.ContractFactory(arts.RoyaDailyClaim.abi, arts.RoyaDailyClaim.bytecode, owner).deploy();
    await claim.waitForDeployment();
    await (await owner.sendTransaction({ to: claim.target, value: parseEther('10') })).wait();
  });

  it('first claim pays exactly 1 ZTH', async function () {
    const before = await hre.ethers.provider.getBalance(alice.address);
    await (await claim.connect(alice).claim()).wait();
    assert.equal(await claim.lastClaimAt(alice.address) > 0n, true);
    assert.equal((await hre.ethers.provider.getBalance(alice.address)) - before > parseEther('0.99'), true);
    assert.equal(await hre.ethers.provider.getBalance(claim.target), parseEther('9'));
  });

  it('blocks a second claim inside 24 hours and reports the countdown', async function () {
    const next = await claim.nextClaimAt(alice.address);
    assert.equal(next > BigInt((await hre.ethers.provider.getBlock('latest')).timestamp), true);
    await assert.rejects(claim.connect(alice).claim(), revertsWith(claim)('TooSoon'));
  });

  it('wallets have independent cooldowns', async function () {
    await (await claim.connect(bob).claim()).wait();
    await assert.rejects(claim.connect(alice).claim(), revertsWith(claim)('TooSoon'));
  });

  it('allows the next claim after 24 hours', async function () {
    await hre.network.provider.send('evm_increaseTime', [24 * 3600]);
    await hre.network.provider.send('evm_mine');
    await (await claim.connect(alice).claim()).wait();
    assert.equal(await hre.ethers.provider.getBalance(claim.target), parseEther('7'));
  });

  it('reverts when the pool is empty', async function () {
    const empty = await new hre.ethers.ContractFactory(arts.RoyaDailyClaim.abi, arts.RoyaDailyClaim.bytecode, owner).deploy();
    await empty.waitForDeployment();
    await assert.rejects(empty.connect(alice).claim(), revertsWith(empty)('PoolEmpty'));
  });

  it('only the owner withdraws', async function () {
    await assert.rejects(claim.connect(alice).withdraw(alice.address, 1n), revertsWith(claim)('NotOwner'));
    await (await claim.withdraw(owner.address, parseEther('7'))).wait();
  });
});
