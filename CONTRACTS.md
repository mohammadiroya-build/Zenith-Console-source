# Contract addresses

Network: Zenith EVM Testnet, chain id 936486
RPC: https://rpc.testnet.zenith.network/
Explorer: https://explorer.testnet.zenith.network/
Faucet: https://explorer.testnet.zenith.network/faucet

## Deployed contracts

These are the current contracts on chain 936486. The same six addresses are
wired into the `DEPLOYED` block of `app/js/config.js`, and their source is
verified on the explorer.

| Contract | Address |
| --- | --- |
| RoyaToken (implementation) | 0xd001C2daa6681d6FD737F5D5F197885289AEDA06 |
| RoyaPool (implementation) | 0xAbD0163A531F7860DCcF6cC22839785D5b0E4C21 |
| RoyaFactory | 0xF9821104f4956e9205c735FBaFFFFEd28686Da95 |
| RoyaSwap | 0xe57AEA293F0E88806Be9542b05E18E8EFB85ee38 |
| RoyaGifts | 0xD3D9C324B55eC6dF066b11C5002eadEAD0cC354a |




## Tokens on this network

| Token | Address | Note |
| --- | --- | --- |
| wCC (Wrapped CC) | 0xd87277099164e16c67d0b5d430968edab856e951 | ERC20 wrapper of DevCC, 10 decimals, minted by the Zenith Gateway |

Tokens created through the app live under the factory above and appear in the
app as soon as the factory address is in the config.


