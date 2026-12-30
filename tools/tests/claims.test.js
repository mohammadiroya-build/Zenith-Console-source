const assert = require('node:assert/strict');
const hre = require('hardhat');
const { Wallet, keccak256, toUtf8Bytes, zeroPadValue, toBeHex, getBytes, concat, hexlify, parseEther, Signature, id } = hre.ethers;

const GIFTS_ABI = require('../artifacts.json').RoyaGifts.abi;
const GIFTS_BC = require('../artifacts.json').RoyaGifts.bytecode;

function q32(v) { return zeroPadValue(toBeHex(v), 32); }

describe('RoyaGifts has no claim limits', function () {
  let gifts, alice, bob, signerW;

  const domainSep = () => keccak256(concat([
    keccak256(toUtf8Bytes('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)')),
    keccak256(toUtf8Bytes('ZenithGifts')),
    keccak256(toUtf8Bytes('1')),
    q32(31337),
    q32(gifts.target),
  ]));
  const digestFor = (gid, recipient, nonce) => keccak256(concat([
    toUtf8Bytes('\x19\x01'), domainSep(),
    keccak256(concat([keccak256(toUtf8Bytes('Claim(bytes32 giftId,address recipient,uint256 nonce)')), gid, q32(recipient), q32(nonce)])),
  ]));

  const BUDGET = parseEther('0.01');
  const acceptTypes = {
    AcceptGift: [
      { name: 'giftId', type: 'bytes32' },
      { name: 'recipient', type: 'address' },
      { name: 'nonce', type: 'uint256' },
      { name: 'deadline', type: 'uint256' },
    ],
  };

  async function makeGift(from, zth, signer, tag) {
    const gid = hexlify(getBytes(keccak256(toUtf8Bytes(tag))));
    await (await gifts.connect(from).createSponsoredGift(gid, signer.address, 0, parseEther(zth), { value: parseEther(zth) + BUDGET })).wait();
    return gid;
  }
  async function redeem(gid, who, signer) {
    const recipient = who.address;
    const nonce = (await gifts.getGift(gid)).nonce;
    const sig = Signature.from(signer.signingKey.sign(digestFor(gid, recipient, nonce))).serialized;
    const deadline = (await hre.ethers.provider.getBlock('latest')).timestamp + 3600;
    const accept = await who.signTypedData(
      { name: 'ZenithGifts', version: '1', chainId: 31337, verifyingContract: gifts.target },
      acceptTypes,
      { giftId: gid, recipient, nonce, deadline }
    );
    await (await gifts.redeemSigned(gid, recipient, nonce, sig, deadline, accept)).wait();
  }

  before(async function () {
    [alice, bob] = await hre.ethers.getSigners();
    signerW = Wallet.createRandom();
    gifts = await new hre.ethers.ContractFactory(GIFTS_ABI, GIFTS_BC, alice).deploy();
    await gifts.deploymentTransaction().wait();
  });

  it('a first time wallet can claim far more than the old 3 ZTH first window', async function () {
    const r = Wallet.createRandom().connect(hre.ethers.provider);
    await redeem(await makeGift(alice, '50', signerW, 'a1'), r, signerW);
    assert.equal(await hre.ethers.provider.getBalance(r.address), parseEther('50'));
  });

  it('repeated claims in the same window are not blocked any more', async function () {
    const r = Wallet.createRandom().connect(hre.ethers.provider);
    await redeem(await makeGift(alice, '2', signerW, 'b1'), r, signerW);
    await redeem(await makeGift(alice, '2', signerW, 'b2'), r, signerW);
    await redeem(await makeGift(alice, '0.1', signerW, 'b3'), r, signerW);
    assert.equal(await hre.ethers.provider.getBalance(r.address), parseEther('4.1'));
  });

  it('an old wallet keeps claiming without the 1 ZTH per day cap', async function () {
    const r = Wallet.createRandom().connect(hre.ethers.provider);
    await redeem(await makeGift(alice, '1', signerW, 'c1'), r, signerW);
    await hre.network.provider.send('evm_increaseTime', [25 * 3600]);
    await hre.network.provider.send('evm_mine');
    await redeem(await makeGift(alice, '10', signerW, 'c2'), r, signerW);
    await hre.network.provider.send('evm_increaseTime', [3600]);
    await hre.network.provider.send('evm_mine');
    await redeem(await makeGift(alice, '10', signerW, 'c3'), r, signerW);
    assert.equal(await hre.ethers.provider.getBalance(r.address), parseEther('21'));
  });

  it('claimWindow is gone from the contract', async function () {
    assert.equal(typeof gifts.claimWindow, 'undefined');
  });
});
