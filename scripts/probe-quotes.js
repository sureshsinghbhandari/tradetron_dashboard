/**
 * Tries the live prices once, without the dashboard: npm run probe:quotes
 * Reads brokers.local.json, asks for a sample, and says what answered. Prints prices only, never keys.
 */
import path from 'node:path';
import { ROOT } from '../src/config.js';
import { loadQuoteService, parseOption } from '../src/quotes.js';

const { service, warning } = await loadQuoteService(path.resolve(ROOT, process.env.TT_BROKERS || 'brokers.local.json'));
if (warning) console.log(warning);
if (!service) {
  console.log('No broker is set up. Copy brokers.example.json to brokers.local.json and fill it in.');
  process.exit(0);
}
const samples = process.argv.slice(2);
for (const [cur, p] of Object.entries(service.providers)) {
  if (!p) continue;
  const indian = (s) => /^(NIFTY|BANKNIFTY|FINNIFTY|MIDCPNIFTY|SENSEX)$/i.test(parseOption(s)?.underlying || s.split(/\s+/)[0]);
  const list = samples.filter((s) => (cur === 'USD') === !indian(s));
  const asks = list.length ? list : cur === 'USD' ? ['SPY'] : ['NIFTY', 'BANKNIFTY'];
  try {
    const got = await p.quote(asks);
    console.log(`${p.name}:`);
    for (const s of asks) console.log(`  ${s}${parseOption(s) ? '' : ' (underlying)'}: ${got.has(s) ? got.get(s).price : 'no price (not found)'}`);
  } catch (err) {
    console.log(`${p.name}: ${err.message}`);
  }
}
console.log('Pass option symbols as arguments to test them, e.g.: npm run probe:quotes -- "NIFTY 29DEC26 24500 CE"');
