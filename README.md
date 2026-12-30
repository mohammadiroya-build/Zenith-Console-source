# Zenith Console

Zenith Console is a testnet console for the EVM layer that settles on Canton Network. It gives you one place to create a token, trade it, send it as a gift link, burn it, and check what your wallet holds, all against the Zenith EVM testnet without installing anything.

**Live app:** https://zenithconsole.assistant-7dd.workers.dev/

## What you can do

- Open the dashboard for a quick read on the network and your own balances.
- Create a token and its pool in a single transaction. The factory handles the wiring, so a new token is tradable as soon as it exists.
- Swap between ZTH ,CC and any token listed in the console at the rate the contract keeps for that token.
- Send a gift link in ZTH or CC that a recipient can claim with a wallet holding nothing, not even gas.
- Burn tokens you hold, at any token address, with no cap on the amount.
- Claim test network funds from the faucet so you have something to work with.

## How the contracts fit together

| Contract | What it does |
| --- | --- |
| RoyaToken | A bare ERC-20 with a burn function. Every token created in the console is a clone of it. |
| RoyaPool | The ZTH and token pool the factory creates for each token, holding its launch price. |
| RoyaFactory | Creates the token and its pool in one transaction and keeps the registry of tokens. |
| RoyaGifts | Gift links claimed with a signed message instead of a paid transaction. |
| RoyaSwap | Direct exchange at a fixed rate per token, with no pools and no fees on the trade. |

Tokens and pools are ERC-1167 minimal proxies, so creating a token stays cheap. The gifts and swap contracts are deployed directly.

## Gift links

A gift is meant to be easy to receive, so the sender covers the network cost up front. When a gift is created, a small gas budget travels with the link. The recipient only signs a message to accept it, which means a wallet with zero ZTH can still claim. The browser then completes the claim from the one-time key inside the link, pays the fee from that budget, and sends whatever is left back to the sender. Nothing is left stranded, and the recipient never needs to fund a wallet first.

A gift can carry ZTH or CC. ZTH travels with the gift itself, and CC goes through the token contract, where the console asks for a single approval before it creates the gift. CC keeps its own 10 decimals, so the amount you type is read with CC's precision rather than the 18 decimals used for ZTH. The gas budget is added in both cases, so a gift of CC is just as easy to claim as a gift of ZTH.

The link also carries a validity choice: one day, seven days, or no expiry at all. The claim key behind the link is generated in your browser and travels only inside the link fragment, so it never reaches a server. Anyone holding the link can claim the gift, which is worth remembering before you share it.

## Swapping

Each token has a single fixed rate in ZTH, set by the contract owner, and trades pay exactly that rate. There is no curve, no slippage and no fee taken by the swap itself. The swap page also reads the live balance of every token your wallet holds straight from the chain, so the numbers you see are the numbers on chain.

## Burning

Every token created through the current factory can be burned, and the burn only ever touches the caller's own balance. You can point the burn page at any token address and burn any amount you hold.

## CC on this network

CC is Canton Coin on the EVM side of the network. It carries 10 decimals rather than the 18 you would expect from a token written for an EVM chain, because it mirrors the way Canton Coin is represented on the Canton side. The Zenith Gateway issues it when Canton Coin moves from Canton onto this network, so the balance you see in the console is backed by the coin that moved, not by a separate mint.

The wrapped form, wCC, is the ERC-20 wrapper of DevCC, the testnet stand in for Canton Coin, and the console lists it as a token of the app rather than something you create. That means a CC balance sits next to the tokens you make yourself and is read the same way, straight from the chain. The token address and its decimals live in `app/js/config.js`, so if the gateway ever moves to a new wrapper, that one line is the only place that changes.

## Running it locally

The front end is a static site with no build step.

```bash
cd app
python3 serve.py
```

Then open http://localhost:8777. The `app/` folder also carries small start scripts for Windows and macOS if you prefer those.

## Rebuilding the contract bindings

```bash
cd tools
npm install
node compile.js
node gen-contracts-js.js
```

This compiles the Solidity sources and writes `app/js/contracts.js`, so the interface always matches the contracts it talks to.

## Deploying the contracts

```bash
cd tools
ZENITH_DEPLOY_KEY=<private key> node deploy.js token|factory|gifts
```

Deploy the token implementation first, then the factory with the token address passed in. The key is read from the environment, used in memory only, and never written anywhere. The printed addresses go into `app/js/config.js`.


## Tests

```bash
cd tools/tests
npm install
npm test
```

## Contracts on chain 936486

The current deployment is wired into `app/js/config.js` and its source is verified on the explorer.

| Contract | Address |
| --- | --- |
| RoyaGifts | 0xD3D9C324B55eC6dF066b11C5002eadEAD0cC354a |
| RoyaFactory | 0xF9821104f4956e9205c735FBaFFFFEd28686Da95 |
| RoyaToken (implementation) | 0xd001C2daa6681d6FD737F5D5F197885289AEDA06 |
| RoyaPool (implementation) | 0xAbD0163A531F7860DCcF6cC22839785D5b0E4C21 |
| RoyaSwap | 0xe57AEA293F0E88806Be9542b05E18E8EFB85ee38 |

## Author

ROYA
