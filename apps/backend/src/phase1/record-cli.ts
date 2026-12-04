import { Phase1MarketRecorder } from './recorder.js';

function readArg(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const outputDir = readArg(args, '--out') ?? '.local-data/phase1/latest';
  const durationSecRaw = readArg(args, '--duration-sec');
  const durationMs = durationSecRaw !== undefined ? Number(durationSecRaw) * 1_000 : undefined;
  const startRaw = readArg(args, '--start-at-utc');
  const endRaw = readArg(args, '--end-at-utc');
  let windowEndMs: number | undefined;
  if (args.includes('--start-at-utc') || args.includes('--end-at-utc')) {
    const startAt = Date.parse(startRaw ?? '');
    const endAt = Date.parse(endRaw ?? '');
    if (!startRaw?.endsWith('Z') || !endRaw?.endsWith('Z') || !Number.isFinite(startAt)
      || !Number.isFinite(endAt) || endAt <= startAt || endAt <= Date.now() || durationSecRaw !== undefined) {
      throw new Error('Pass ordered UTC --start-at-utc and --end-at-utc values without --duration-sec');
    }
    windowEndMs = endAt;
    while (Date.now() < startAt) {
      await new Promise<void>((resolve) => setTimeout(resolve, Math.min(60_000, Math.max(0, startAt - Date.now()))));
    }
  }
  const injectDisconnectSecRaw = readArg(args, '--inject-disconnect-sec');
  const injectDisconnectAtMs = injectDisconnectSecRaw !== undefined
    ? Number(injectDisconnectSecRaw) * 1_000
    : undefined;
  const injectDelayedMsRaw = readArg(args, '--inject-delayed-conn1-snapshot-ms');
  const injectDelayedConn1SnapshotMs = injectDelayedMsRaw !== undefined
    ? Number(injectDelayedMsRaw)
    : undefined;
  const pollSecRaw = readArg(args, '--funding-poll-sec');
  const fundingPollIntervalMs = pollSecRaw !== undefined ? Number(pollSecRaw) * 1_000 : undefined;
  const overwrite = args.includes('--overwrite');
  const noCrossex = args.includes('--no-crossex');

  const recorder = new Phase1MarketRecorder({
    outputDir,
    overwrite,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(windowEndMs !== undefined ? { windowEndMs } : {}),
    ...(injectDisconnectAtMs !== undefined ? { injectDisconnectAtMs } : {}),
    ...(injectDelayedConn1SnapshotMs !== undefined ? { injectDelayedConn1SnapshotMs } : {}),
    ...(fundingPollIntervalMs !== undefined ? { fundingPollIntervalMs } : {}),
    includeCrossexBypass: !noCrossex,
    includeCrossexDepth20: args.includes('--crossex-depth-20'),
    crossexEthDepthOnly: args.includes('--crossex-eth-depth-only'),
  });

  const summary = await recorder.run();
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
