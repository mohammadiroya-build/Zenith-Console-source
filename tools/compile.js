const fs = require('fs');
const path = require('path');
const solc = require('solc');

function findImports(p) {
  try { return { contents: fs.readFileSync(path.join(__dirname, 'contracts', p), 'utf8') }; }
  catch (e) { return { error: 'not found: ' + p }; }
}

function build(files, viaIR) {
  const sources = {};
  files.forEach((f) => { sources[f] = { content: fs.readFileSync(path.join(__dirname, 'contracts', f), 'utf8') }; });
  const input = {
    language: 'Solidity',
    sources,
    settings: {
      optimizer: { enabled: true, runs: 200 },
      viaIR,
      evmVersion: 'cancun',
      outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object'] } },
    },
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input), { import: findImports }));
  const fatal = (out.errors || []).filter((e) => e.severity === 'error');
  if (fatal.length) { console.error(fatal.map((e) => e.formattedMessage).join('\n')); process.exit(1); }
  return out.contracts;
}

const result = {};
const units = [
  build(['RoyaToken.sol', 'RoyaPool.sol', 'RoyaFactory.sol'], false),
  build(['RoyaGifts.sol', 'RoyaSwap.sol', 'RoyaDailyClaim.sol'], true),
];
units.forEach((contracts) => {
  Object.values(contracts).forEach((file) => {
    Object.entries(file).forEach(([name, c]) => {
      if (!c.evm.bytecode.object) return;
      result[name] = { abi: c.abi, bytecode: '0x' + c.evm.bytecode.object };
      console.log(name, 'bytecode bytes:', Math.floor(c.evm.bytecode.object.length / 2));
    });
  });
});

fs.writeFileSync(path.join(__dirname, 'artifacts.json'), JSON.stringify(result, null, 1));
console.log('artifacts.json written');
