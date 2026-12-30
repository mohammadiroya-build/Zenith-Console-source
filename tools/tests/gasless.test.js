const assert = require('node:assert/strict');
const hre = require('hardhat');
const { Wallet, parseEther, id, hexlify, randomBytes, keccak256, toUtf8Bytes, Signature } = hre.ethers;

const arts = require('../artifacts.json');
const ZERO = '0x' + '00'.repeat(20);
const BUDGET = parseEther('0.1');

describe('RoyaGifts sponsored claims', function () {
  let gifts, owner, sender, relayer, recipient, other, token;

  const domain = () => ({ name: 'ZenithGifts', version: '1', chainId: 31337, verifyingContract: gifts.target });
  const types = {
    AcceptGift: [
      { name: 'giftId', type: 'bytes32' },
      { name: 'recipient', type: 'address' },
      { name: 'nonce', type: 'uint256' },
      { name: 'deadline', type: 'uint256' },
    ],
  };
  const claimTypes = {
    Claim: [
      { name: 'giftId', type: 'bytes32' },
      { name: 'recipient', type: 'address' },
      { name: 'nonce', type: 'uint256' },
    ],
  };

  async function sponsored(zth, tag) {
    const gid = hexlify(randomBytes(32));
    const link = Wallet.createRandom();
    await (await gifts.connect(sender).createSponsoredGift(gid, link.address, 0, parseEther(zth), { value: parseEther(zth) + BUDGET })).wait();
    return { gid, link };
  }

  async function signAll(gid, link, to, deadline) {
    const g = await gifts.getGift(gid);
    const linkSig = Signature.from(await link.signTypedData(domain(), claimTypes, { giftId: gid, recipient: to.address, nonce: g.nonce })).serialized;
    const accept = await to.signTypedData(domain(), types, { giftId: gid, recipient: to.address, nonce: g.nonce, deadline });
    return { nonce: g.nonce, linkSig, accept };
  }

  async function rejectsWith(promise, name) {
    const selector = gifts.interface.getError(name).selector;
    await assert.rejects(promise, (e) => String(e.message).includes(selector.slice(2)));
  }

  async function now() {
    return (await hre.ethers.provider.getBlock('latest')).timestamp;
  }

  before(async function () {
    [owner, sender, relayer, other] = await hre.ethers.getSigners();
    recipient = Wallet.createRandom().connect(hre.ethers.provider);
    gifts = await new hre.ethers.ContractFactory(arts.RoyaGifts.abi, arts.RoyaGifts.bytecode, owner).deploy();
    await gifts.waitForDeployment();
    token = await new hre.ethers.ContractFactory(arts.RoyaToken.abi, arts.RoyaToken.bytecode, owner).deploy();
    await token.waitForDeployment();
  });

  it('funds the link key with the gas budget and escrows only the gift amount', async function () {
    const { gid, link } = await sponsored('0.5');
    assert.equal(await hre.ethers.provider.getBalance(link.address), BUDGET);
    assert.equal(await hre.ethers.provider.getBalance(gifts.target), parseEther('0.5'));
    assert.equal((await gifts.getGift(gid)).amount, parseEther('0.5'));
    const { gid: g2 } = await sponsored('0.25');
    assert.equal((await gifts.getGift(g2)).amount, parseEther('0.25'));
  });

  it('a recipient with zero balance claims while the link key pays for gas', async function () {
    assert.equal(await hre.ethers.provider.getBalance(recipient.address), 0n);
    const { gid, link } = await sponsored('0.4');
    const dl = (await now()) + 600;
    const s = await signAll(gid, link, recipient, dl);
    const before = await hre.ethers.provider.getBalance(link.address);
    const linkConn = link.connect(hre.ethers.provider);
    const tx = await gifts.connect(linkConn).redeemSigned(gid, recipient.address, s.nonce, s.linkSig, dl, s.accept);
    const rc = await tx.wait();
    assert.equal(await hre.ethers.provider.getBalance(recipient.address), parseEther('0.4'));
    assert.equal((await gifts.getGift(gid)).status, 2n);
    assert.equal(before > (await hre.ethers.provider.getBalance(link.address)), true);
  });

  it('rejects a second claim of the same gift', async function () {
    const { gid, link } = await sponsored('0.1');
    const to = Wallet.createRandom().connect(hre.ethers.provider);
    const dl = (await now()) + 600;
    const s = await signAll(gid, link, to, dl);
    await (await gifts.connect(relayer).redeemSigned(gid, to.address, s.nonce, s.linkSig, dl, s.accept)).wait();
    await rejectsWith(gifts.connect(relayer).redeemSigned(gid, to.address, s.nonce, s.linkSig, dl, s.accept), 'GiftNotActive');
  });

  it('rejects a recipient signature from another wallet', async function () {
    const { gid, link } = await sponsored('0.1');
    const dl = (await now()) + 600;
    const s = await signAll(gid, link, recipient, dl);
    const forged = await other.signTypedData(domain(), types, { giftId: gid, recipient: recipient.address, nonce: s.nonce, deadline: dl });
    await rejectsWith(gifts.connect(relayer).redeemSigned(gid, recipient.address, s.nonce, s.linkSig, dl, forged), 'BadRecipientSignature');
  });

  it('rejects an expired recipient signature', async function () {
    const { gid, link } = await sponsored('0.1');
    const dl = (await now()) - 1;
    const s = await signAll(gid, link, recipient, dl);
    await rejectsWith(gifts.connect(relayer).redeemSigned(gid, recipient.address, s.nonce, s.linkSig, dl, s.accept), 'SignatureExpired');
  });

  it('rejects a wrong link key', async function () {
    const { gid } = await sponsored('0.1');
    const wrong = Wallet.createRandom();
    const dl = (await now()) + 600;
    const s = await signAll(gid, wrong, recipient, dl);
    await rejectsWith(gifts.connect(relayer).redeemSigned(gid, recipient.address, s.nonce, s.linkSig, dl, s.accept), 'BadSignature');
  });

  it('rejects an accept signature that names a different deadline', async function () {
    const { gid, link } = await sponsored('0.1');
    const dl = (await now()) + 600;
    const s = await signAll(gid, link, recipient, dl);
    await rejectsWith(gifts.connect(relayer).redeemSigned(gid, recipient.address, s.nonce, s.linkSig, dl + 1000, s.accept), 'BadRecipientSignature');
  });

  it('sponsored ZTH gifts have no claim limit any more', async function () {
    const to = Wallet.createRandom().connect(hre.ethers.provider);
    const a = await sponsored('3');
    let dl = (await now()) + 600;
    let s = await signAll(a.gid, a.link, to, dl);
    await (await gifts.connect(relayer).redeemSigned(a.gid, to.address, s.nonce, s.linkSig, dl, s.accept)).wait();
    const b = await sponsored('3');
    dl = (await now()) + 600;
    s = await signAll(b.gid, b.link, to, dl);
    await (await gifts.connect(relayer).redeemSigned(b.gid, to.address, s.nonce, s.linkSig, dl, s.accept)).wait();
    assert.equal(await hre.ethers.provider.getBalance(to.address), parseEther('6'));
  });

  it('sponsored token gifts pay out tokens and keep the gas budget on the link key', async function () {
    const tkn = await new hre.ethers.ContractFactory(arts.RoyaToken.abi, arts.RoyaToken.bytecode, sender).deploy();
    await tkn.initialize('Test', 'TST', parseEther('1000'));
    await (await tkn.approve(gifts.target, parseEther('100'))).wait();
    const gid = hexlify(randomBytes(32));
    const link = Wallet.createRandom();
    await (await gifts.connect(sender).createSponsoredTokenGift(gid, tkn.target, parseEther('100'), link.address, 0, { value: BUDGET })).wait();
    assert.equal(await hre.ethers.provider.getBalance(link.address), BUDGET);
    const to = Wallet.createRandom().connect(hre.ethers.provider);
    const dl = (await now()) + 600;
    const s = await signAll(gid, link, to, dl);
    await (await gifts.connect(link.connect(hre.ethers.provider)).redeemSigned(gid, to.address, s.nonce, s.linkSig, dl, s.accept)).wait();
    assert.equal(await tkn.balanceOf(to.address), parseEther('100'));
  });

  it('creating a sponsored gift without a gas budget fails', async function () {
    const link = Wallet.createRandom();
    await rejectsWith(gifts.connect(sender).createSponsoredGift(hexlify(randomBytes(32)), link.address, 0, parseEther('1'), { value: parseEther('1') }), 'MissingGasBudget');
  });

  it('the creator can still cancel a sponsored gift', async function () {
    const { gid } = await sponsored('0.3');
    const before = await hre.ethers.provider.getBalance(sender.address);
    await (await gifts.connect(sender).cancelGift(gid)).wait();
    assert.equal((await gifts.getGift(gid)).status, 3n);
    assert.equal(await hre.ethers.provider.getBalance(sender.address) > before, true);
  });
});

describe('RoyaToken burn', function () {
  let tkn, a, b;

  before(async function () {
    [a, b] = await hre.ethers.getSigners();
    tkn = await new hre.ethers.ContractFactory(arts.RoyaToken.abi, arts.RoyaToken.bytecode, a).deploy();
    await tkn.initialize('Burn Test', 'BRN', parseEther('1000'));
  });

  it('lowers balance and total supply', async function () {
    await (await tkn.burn(parseEther('250'))).wait();
    assert.equal(await tkn.balanceOf(a.address), parseEther('750'));
    assert.equal(await tkn.totalSupply(), parseEther('750'));
  });

  it('emits a transfer to the zero address', async function () {
    await assert.doesNotReject(async () => {
      const r = await (await tkn.burn(parseEther('1'))).wait();
      const ev = r.logs.map((l) => tkn.interface.parseLog(l)).find((e) => e && e.name === 'Transfer');
      assert.equal(ev.args.to, ZERO);
    });
  });

  it('an approved spender cannot burn tokens of another holder', async function () {
    await (await tkn.transfer(b.address, parseEther('100'))).wait();
    await (await tkn.connect(b).approve(a.address, parseEther('100'))).wait();
    assert.equal(await tkn.allowance(b.address, a.address), parseEther('100'));
    await (await tkn.transferFrom(b.address, a.address, parseEther('10'))).wait();
    const balB = await tkn.balanceOf(b.address);
    const supply = await tkn.totalSupply();
    await (await tkn.connect(a).burn(parseEther('10'))).wait();
    assert.equal(await tkn.balanceOf(b.address), balB, 'b balance untouched');
    assert.equal(await tkn.totalSupply(), supply - parseEther('10'), 'only the spender supply burned');
    await assert.rejects(tkn.connect(a).burn(parseEther('1000')), /insufficient balance/);
  });

  it('reverts when the balance is too small', async function () {
    await assert.rejects(tkn.connect(b).burn(parseEther('200')), /insufficient balance/);
    await assert.rejects(tkn.burn(parseEther('100000')), /insufficient balance/);
  });

  it('cannot be initialized twice, even after everything is burned', async function () {
    const t2 = await new hre.ethers.ContractFactory(arts.RoyaToken.abi, arts.RoyaToken.bytecode, a).deploy();
    await t2.initialize('X', 'X', 10n);
    await t2.burn(10n);
    await assert.rejects(t2.initialize('Y', 'Y', 5n), /already initialized/);
  });
});
