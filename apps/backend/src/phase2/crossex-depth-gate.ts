import { Decimal } from 'decimal.js';
import { z } from 'zod';
import {
  HyperliquidOrderBookStateMachine,
  type DepthWalkResult,
  type PriceLevel,
} from '../phase1/orderbook-state.js';
import { evaluateBookValidity, type ReplayBookSource } from '../phase1/replay.js';
import type { RecordedMarketEvent } from '../phase1/types.js';

export const CROSSEX_ETH_SYMBOLS = ['BINANCE_FUTURE_ETH_USDT', 'HYPERLIQUID_FUTURE_ETH_USDC'] as const;
const venues = ['BINANCE', 'HYPERLIQUID'] as const;
type Venue = typeof venues[number];
const ageLimits = { maxRecvAgeMs: 15_000, maxSourceAgeMs: 15_000, futureSourceToleranceMs: 2_000 };
const levelSchema = z.tuple([
  z.string().regex(/^\d+(\.\d+)?$/).refine((value) => new Decimal(value).gt(0)),
  z.string().regex(/^\d+(\.\d+)?$/),
]);
const snapshotSchema = z.object({
  s: z.string(),
  ts: z.number().int().positive(),
  a: z.array(levelSchema).max(20),
  b: z.array(levelSchema).max(20),
});

interface DepthLegEvidence {
  symbol: string;
  recvSeq: number | null;
  recvAgeMs: number | null;
  sourceAgeMs: number | null;
  buy: DepthWalkResult | null;
  sell: DepthWalkResult | null;
  visibleBuyQtyEth: string | null;
  visibleSellQtyEth: string | null;
  validUntil: number | null;
  reason: string | null;
}

export class CrossExDepthGate {
  // Each order_book_20 frame replaces the entire visible book, just like native HL snapshots.
  private readonly legs = CROSSEX_ETH_SYMBOLS.map((symbol, index) => ({
    symbol, venue: venues[index]!,
    book: new HyperliquidOrderBookStateMachine(), recvSeq: null as number | null, malformed: false,
  }));
  private generation = 0;
  private connected = false;

  processEvent(event: RecordedMarketEvent): readonly Venue[] {
    if (event.type === 'conn_event' && event.venue === 'CROSSEX') {
      if (event.status === 'open' && event.connGen > this.generation) {
        this.generation = event.connGen;
        this.connected = true;
        for (const leg of this.legs) {
          leg.book.onConnectionOpen(event.connGen);
          leg.recvSeq = null;
          leg.malformed = false;
        }
        return venues;
      } else if (event.status !== 'open' && event.connGen === this.generation) {
        this.connected = false;
        for (const leg of this.legs) leg.book.onConnectionDisconnect(event.connGen);
        return venues;
      }
      return [];
    }
    if (event.type !== 'cx_raw' || event.channel !== 'order_book_20'
      || !this.connected || event.connGen !== this.generation) return [];
    const leg = this.legs.find(({ symbol }) => symbol === event.symbol);
    if (!leg) return [];

    const snapshot = snapshotSchema.safeParse(event.payload);
    if (!snapshot.success || snapshot.data.s !== leg.symbol) {
      leg.malformed = true;
      return [leg.venue];
    }
    const { ts, b, a } = snapshot.data;
    const result = leg.book.onSnapshot({
      connGen: event.connGen, recvTs: event.recvTs, sourceTs: ts, bids: b, asks: a,
    });
    if (result.kind === 'applied') {
      leg.recvSeq = event.recvSeq;
      leg.malformed = false;
      return [leg.venue];
    }
    return [];
  }

  replayBooks(qtyEth: string): ReplayBookSource {
    let observedFx = false;
    return {
      processEvent: (event) => {
        if (event.type === 'fx_rate') {
          const usable = event.source !== 'parity_fallback' && new Decimal(event.rate).gt(0);
          if (usable === observedFx) return [];
          observedFx = usable;
          return venues;
        }
        return this.processEvent(event);
      },
      book: (venue) => {
        const leg = this.legs.find((item) => item.venue === venue)!;
        const view = leg.book.view();
        if (leg.malformed) return { view: null, status: 'CROSSEX_MALFORMED_SNAPSHOT' };
        if (!this.connected) return { view: null, status: 'CROSSEX_DISCONNECTED' };
        if (!view) return { view: null, status: 'CROSSEX_WAITING_FOR_SNAPSHOT' };
        if (!observedFx) return { view: null, status: 'CROSSEX_FX_UNAVAILABLE' };
        if (!view.walkAsks(qtyEth).fillable || !view.walkBids(qtyEth).fillable) {
          return { view: null, status: 'CROSSEX_INSUFFICIENT_VISIBLE_DEPTH' };
        }
        return { view, status: 'SYNCED' };
      },
    };
  }

  evaluate(atMs: number, qtyEth = '0.500') {
    const visibleQty = (levels: readonly PriceLevel[]) =>
      levels.reduce((total, [, qty]) => total.plus(qty), new Decimal(0)).toString();
    const legs = this.legs.map(({ symbol, book, recvSeq, malformed }): DepthLegEvidence => {
      const view = book.view();
      const evidence = {
        symbol,
        recvSeq: view ? recvSeq : null,
        recvAgeMs: view ? atMs - view.recvTs : null,
        sourceAgeMs: view ? atMs - view.sourceTs : null,
        buy: null,
        sell: null,
        visibleBuyQtyEth: null,
        visibleSellQtyEth: null,
        validUntil: null,
      };
      if (!this.connected) return { ...evidence, reason: 'CROSSEX_DISCONNECTED' };
      if (malformed) return { ...evidence, reason: 'CROSSEX_MALFORMED_SNAPSHOT' };
      if (!view) return { ...evidence, reason: 'CROSSEX_WAITING_FOR_SNAPSHOT' };
      if (view.recvTs > atMs) return { ...evidence, reason: 'CROSSEX_FUTURE_RECEIPT' };
      const check = evaluateBookValidity(view, atMs, ageLimits, book.getState());
      if (!check.valid) return { ...evidence, reason: check.reason };
      const buy = view.walkAsks(qtyEth);
      const sell = view.walkBids(qtyEth);
      const { asks, bids } = view.snapshot();
      return {
        ...evidence, buy, sell, validUntil: check.validUntil,
        visibleBuyQtyEth: visibleQty(asks),
        visibleSellQtyEth: visibleQty(bids),
        reason: buy.fillable && sell.fillable ? null : 'CROSSEX_INSUFFICIENT_VISIBLE_DEPTH',
      };
    });
    return { connGen: this.generation, allowNewRisk: legs.every((leg) => leg.reason === null), legs };
  }
}
