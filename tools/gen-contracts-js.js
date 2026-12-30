const fs = require('fs');
const path = require('path');

const arts = JSON.parse(fs.readFileSync(path.join(__dirname, 'artifacts.json'), 'utf8'));

const keep = ['RoyaToken', 'RoyaPool', 'RoyaFactory', 'RoyaGifts', 'RoyaSwap', 'RoyaDailyClaim'];
const parts = [];
for (const name of keep) {
  const a = arts[name];
  if (!a) continue;
  const bc = a.bytecode ? "    bytecode: " + JSON.stringify(a.bytecode) + ',\n' : '';
  parts.push(
    '  ' + name + ': {\n' +
    "    abi: " + JSON.stringify(a.abi) + ',\n' +
    bc +
    '  },'
  );
}

const out = 'window.ZENITH_CONTRACTS = {\n' + parts.join('\n') + '\n};\n';
const target = path.join(__dirname, '..', 'app', 'js', 'contracts.js');
fs.writeFileSync(target, out);
console.log('wrote ' + target);
