// Smoke test: reads live Bittensor Finney storage exactly like the web app.
// Usage: npm run smoke:node
const RPC = 'https://entrypoint-finney.opentensor.ai:443';
const MODULE_PREFIX = '658faa385070e074c85bf6b568cf0555'; // twox128("SubtensorModule")
const MAPS = {
  SubnetworkN: 'a1048e9d244171852dfe8db314dc68ca',
  Tempo: '7641384bb339f3758acddfd7053d3317',
  SubnetAlphaIn: '2ce12f7007574647d692ac7edf8b7a53',
  SubnetMovingPrice: '1abf1b0f4fd14f7b72ee50f9d91d5915',
  Burn: '01be1755d08418802946bca51b686325',
  SubnetVolume: '3c3226e141696000b4b239c65bc2b2b4',
  NetworkRegisteredAt: '271d29b9b717ce3d8c571f1cbc180fa2',
};
let id = 0;
async function rpc(method, params) {
  const res = await fetch(RPC, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
  if (!res.ok) throw new Error(`HTTP ${res.status} on ${method}`);
  const json = await res.json();
  if (json.error) throw new Error(`${method}: ${json.error.message}`);
  return json.result;
}
const decodeLE = (hex) => { if (!hex) return null; const b = Buffer.from(hex.slice(2), 'hex');
  let v = 0n; for (let i = b.length - 1; i >= 0; i--) v = (v << 8n) | BigInt(b[i]); return v; };

const header = await rpc('chain_getHeader', []);
const block = parseInt(header.number, 16);
const totalNetworks = Number(decodeLE(await rpc('state_getStorage',
  ['0x' + MODULE_PREFIX + '5f3bb7bcd0a076a48abf8c256d221721'])));
const issuanceTao = Number(decodeLE(await rpc('state_getStorage',
  ['0x' + MODULE_PREFIX + '57c875e4cff74148e4628f264b974c80']))) / 1e9;
console.log(`Finney block height : ${block.toLocaleString('en-US')}`);
console.log(`TotalNetworks       : ${totalNetworks}`);
console.log(`TotalIssuance       : ${issuanceTao.toLocaleString('en-US')} TAO`);
for (const [name, item] of Object.entries(MAPS)) {
  const keys = await rpc('state_getKeysPaged', ['0x' + MODULE_PREFIX + item, 300, null]);
  const res = await rpc('state_queryStorageAt', [keys.slice(0, 5)]);
  const sample = res[0].changes.map(([k, v]) => {
    const netuid = Buffer.from(k.slice(-4), 'hex').readUInt16LE(0);
    return `SN${netuid}=${decodeLE(v)}`;
  }).join(' ');
  console.log(`${name.padEnd(20)}: ${keys.length} keys · ${sample}`);
}
const price = await (await fetch('https://api.coingecko.com/api/v3/simple/price?ids=bittensor&vs_currencies=usd&include_24hr_change=true&include_market_cap=true')).json();
console.log(`TAO price (CoinGecko): $${price.bittensor.usd} (${price.bittensor.usd_24h_change.toFixed(2)}% 24h, mcap $${Math.round(price.bittensor.usd_market_cap).toLocaleString('en-US')})`);
if (!block || totalNetworks < 100) { console.error('SMOKE FAILED: unexpected chain data'); process.exit(1); }
console.log('SMOKE OK — live Finney storage + CoinGecko reachable, data sane.');
