import { readFileSync } from 'node:fs';
import { Shadow } from './eth-shadow.mjs';
import { fixture } from './eth-fixture.mjs';
import { historical, publicFeed, rules } from './eth-feed.mjs';
import { BINANCE, HYPERLIQUID } from './eth-pair.mjs';

const [, , mode, path, source, configFile = 'docs/eth-framework/config.json'] = process.argv;
const print = v => console.log(JSON.stringify(v, null, 2));
if (!mode) {
  print({ mode: 'LOCKED', liveCapUsdt: 0, commands: ['demo DB', 'replay DB FILE', 'shadow DB SECONDS', 'status DB', 'ledger DB'] });
} else {
  const inspect = ['status', 'ledger'].includes(mode);
  if (!path || path === ':memory:' || (!inspect && !['demo', 'replay', 'shadow'].includes(mode))) {
    throw new Error('Specify a supported shadow command and journal file');
  }
  const config = inspect ? null : JSON.parse(readFileSync(configFile));
  const symbols = [BINANCE, HYPERLIQUID];
  if (mode === 'shadow') {
    if (!Number.isInteger(+source) || +source < 1 || +source > 86400) throw new Error('Expected 1..86400 seconds');
    config.symbols = await rules(symbols);
  }
  if (mode === 'replay' && !source) throw new Error('Missing NDJSON input');
  const runner = new Shadow(path, config, { inspect });
  try {
    const consume = e => runner.accept(e);
    if (mode === 'demo') for (const e of fixture()) await consume(e);
    if (mode === 'replay') await historical(source, consume);
    if (mode === 'shadow') {
      await publicFeed(symbols, Date.now() + Number(source) * 1000, consume);
      if (!runner.planner.market.connected || runner.planner.market.books.size !== 2
        || runner.planner.market.ticks.size !== 2 || !runner.planner.market.fx) {
        runner.s.lock = 'feed_incomplete';
      }
    }
    if (!inspect) {
      if (runner.s.pending || runner.s.position) runner.s.lock ??= 'end_of_input_reconcile';
      runner.save();
    }
    print(mode === 'ledger' ? runner.s : runner.report());
    if (runner.s.lock) process.exitCode = 2;
  } finally {
    runner.close();
  }
}
