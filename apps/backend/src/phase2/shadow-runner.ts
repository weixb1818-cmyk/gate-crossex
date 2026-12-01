import { Decimal } from 'decimal.js';
import type { GateCredentials } from '../credential-vault.js';
import { GateApiError, type CrossExOrderRequest, type GateCrossExOrder } from '../crossex-client.js';
import type { FundingPredictionRecorded, FundingSettledRecorded, RecordedMarketEvent } from '../phase1/types.js';
import type { CrossExDepthGate } from './crossex-depth-gate.js';
import {
  NativeDualMarketAdapter,
  type NativeMarketHealthReport,
} from './native-market-adapter.js';
import {
  buildCrossExShadowOrderIntent,
  roundDecimalToStep,
  type ShadowOrderIntent,
  type SimulatedCrossExGateway,
} from './shadow-gateway.js';
import type { SharedMarginCoordinator } from './shared-margin-coordinator.js';

export interface MakerTakerShadowMetrics {
  signalsEvaluated: number;
  makerQuotesPosted: number;
  makerZeroFillExpired: number;
  makerFullFillWithHedge: number;
  makerPartialFillWithHedge: number;
  makerLateFillDuringCancel: number;
  hedgeZeroOrPartialFailures: number;
  residualExposureCount: number;
  cumulativeHedgeSlippageBps: string;
  scenarioNetPnlUsd: string;
  makerLegNotGuaranteedNote: string;
}

export interface FundingStrategyShadowState {
  hasOpenPosition: boolean;
  direction: 'LONG_BN_SHORT_HL' | 'LONG_HL_SHORT_BN' | null;
  entryTs: number | null;
  qtyEth: string;
  entrySpreadCostUsd: string;
  predictedAnnualizedAtEntryPct: string | null;
  settledFundingUsd: string;
  decisionHistory: Array<{
    ts: number;
    action: 'ENTER' | 'HOLD' | 'EXIT';
    reason: string;
    predictedNetNextPeriodUsd: string;
    exitNetAfterCloseUsd: string;
  }>;
}

const SHADOW_CREDENTIALS: GateCredentials = {
  apiKey: 'shadow-only-no-live-key',
  apiSecret: 'shadow-only-no-live-secret',
};

/**
 * Shadow dual-leg fault & strategy coordinator: validates native direct market health, checks shared
 * margin reservations (enforcing zero live open limit when live cap is zero), generates protective
 * LIMIT+IOC / POC CrossEx payloads, exercises repair on partial/zero/late fills, and logs telemetry.
 */
export class Phase2ShadowCoordinator {
  readonly adapter: NativeDualMarketAdapter;
  readonly margin: SharedMarginCoordinator;
  readonly gateway: SimulatedCrossExGateway;
  private readonly depthGate?: CrossExDepthGate;
  private openingBlockReason: string | null = null;
  private blockedResidualExposureEth = '0';

  constructor(params: {
    adapter: NativeDualMarketAdapter;
    margin: SharedMarginCoordinator;
    gateway: SimulatedCrossExGateway;
    depthGate?: CrossExDepthGate;
  }) {
    this.adapter = params.adapter;
    this.margin = params.margin;
    this.gateway = params.gateway;
    this.depthGate = params.depthGate;
  }

  /**
   * Evaluate one native dual-leg clip and generate shadow intents (never submitting real money orders).
   * If execution in simulator is requested (for fault injection testing), runs full order lifecycle
   * against SimulatedCrossExGateway including protective repair on hedge shortfalls.
   */
  async runShadowEntryClip(params: {
    clipId: string;
    strategyId: string;
    direction: 'LONG_BN_SHORT_HL' | 'LONG_HL_SHORT_BN';
    qtyEth: string;
    atMs: number;
    mode: 'TAKER_TAKER' | 'MAKER_TAKER';
    makerLeg?: 'BINANCE' | 'HYPERLIQUID';
    protectiveSlippageBps?: string;
    accountAvailableMarginUsd?: string;
    executeOnSimulator?: boolean;
  }): Promise<{
    admitted: boolean;
    blockReason: string | null;
    health: NativeMarketHealthReport;
    intents: ShadowOrderIntent[];
    residualExposureEth: string;
    settledReservationMarginUsd: string | null;
    interruptionRecovery?: {
      confirmedOpeningQtyEth: string;
      repairedQtyEth: string;
      needsManualIntervention: boolean;
      reconciliation: ReturnType<SharedMarginCoordinator['reconcileAfterRestart']>;
    };
  }> {
    const health = this.adapter.evaluateHealth(params.atMs, params.qtyEth);
    const initialDepth = this.depthGate?.evaluate(params.atMs, params.qtyEth);
    const depthBlockReason = initialDepth?.allowNewRisk === false
      ? initialDepth.legs.flatMap(({ symbol, reason }) => reason ? [`${symbol}:${reason}`] : []).join('|')
      : null;
    if (this.openingBlockReason || depthBlockReason) {
      return {
        admitted: false,
        blockReason: this.openingBlockReason ?? depthBlockReason,
        health,
        intents: [],
        residualExposureEth: this.blockedResidualExposureEth,
        settledReservationMarginUsd: null,
      };
    }
    if (!health.valid || !health.bnView || !health.hlView) {
      return {
        admitted: false,
        blockReason: `MARKET_INVALID:${health.reasons.join('|')}`,
        health,
        intents: [],
        residualExposureEth: '0',
        settledReservationMarginUsd: null,
      };
    }

    const catalog = this.adapter.getCatalog();
    if (!catalog) {
      return {
        admitted: false,
        blockReason: 'CATALOG_METADATA_MISSING',
        health,
        intents: [],
        residualExposureEth: '0',
        settledReservationMarginUsd: null,
      };
    }

    const longVenue = params.direction === 'LONG_BN_SHORT_HL' ? 'BINANCE' : 'HYPERLIQUID';
    const shortVenue = longVenue === 'BINANCE' ? 'HYPERLIQUID' : 'BINANCE';
    const longBook = longVenue === 'BINANCE' ? health.bnView : health.hlView;
    const shortBook = shortVenue === 'BINANCE' ? health.bnView : health.hlView;
    const longPrice = longBook.bestAsk![0];
    const shortPrice = shortBook.bestBid![0];
    const buildForLeg = (
      venue: 'BINANCE' | 'HYPERLIQUID',
      side: 'BUY' | 'SELL',
      refPrice: string,
      isMaker: boolean,
    ): ShadowOrderIntent => buildCrossExShadowOrderIntent({
      intentId: `${params.clipId}-${venue.toLowerCase()}`,
      symbol: venue === 'BINANCE' ? 'BINANCE_FUTURE_ETH_USDT' : 'HYPERLIQUID_FUTURE_ETH_USDC',
      side,
      semantics: isMaker ? 'MAKER_POC' : 'PROTECTIVE_LIMIT_IOC',
      qtyEth: params.qtyEth,
      referencePrice: refPrice,
      ...(params.protectiveSlippageBps ? { protectiveSlippageBps: params.protectiveSlippageBps } : {}),
      reduceOnly: false,
      catalog,
      decisionTs: params.atMs,
    });

    const makerVenue = params.mode === 'MAKER_TAKER' ? (params.makerLeg ?? longVenue) : null;
    const primaryIsLong = makerVenue ? makerVenue === longVenue : true;

    const firstIntent = primaryIsLong
      ? buildForLeg(longVenue, 'BUY', makerVenue ? longBook.bestBid![0] : longPrice, Boolean(makerVenue))
      : buildForLeg(shortVenue, 'SELL', makerVenue ? shortBook.bestAsk![0] : shortPrice, Boolean(makerVenue));
    const hedgeIntent = primaryIsLong
      ? buildForLeg(shortVenue, 'SELL', shortPrice, false)
      : buildForLeg(longVenue, 'BUY', longPrice, false);
    const intents = [firstIntent, hedgeIntent];
    const perLegNotionalUsdt = Decimal.max(...intents.map((intent) =>
      new Decimal(intent.request.qty!)
        .mul(Decimal.max(intent.referenceBookPrice, intent.request.price ?? '0'))
        .mul(intent.venue === 'BINANCE' ? 1 : health.fxRate),
    ));

    const reservationRes = this.margin.tryReserve({
      reservationId: params.clipId,
      strategyId: params.strategyId,
      mode: 'SHADOW',
      leverage: '5',
      perLegNotionalUsd: perLegNotionalUsdt.toString(),
      atMs: params.atMs,
      accountAvailableMarginUsd: params.accountAvailableMarginUsd,
    });
    if (!reservationRes.ok) {
      return {
        admitted: false,
        blockReason: reservationRes.reason,
        health,
        intents: [],
        residualExposureEth: '0',
        settledReservationMarginUsd: null,
      };
    }

    if (!params.executeOnSimulator) {
      const settled = this.margin.settleReservation(params.clipId, '1');
      return {
        admitted: true,
        blockReason: null,
        health,
        intents,
        residualExposureEth: '0',
        settledReservationMarginUsd: settled?.reservedMarginUsd ?? null,
      };
    }

    try {
      const baselinePositions = this.depthGate
        ? this.margin.reconcileAfterRestart({
            openRemoteOrderIds: [],
            exchangePositions: await this.gateway.queryPositions(),
            expectedPositionsBySymbol: {},
          }).netResidualBySymbol
        : {};
      const submissionDepth = this.depthGate?.evaluate(params.atMs, params.qtyEth);
      if (this.openingBlockReason || (submissionDepth
        && (!submissionDepth.allowNewRisk || submissionDepth.connGen !== initialDepth?.connGen))) {
        this.margin.releaseReservation(params.clipId);
        return {
          admitted: false,
          blockReason: this.openingBlockReason ?? 'SHADOW_DEPTH_CHANGED_BEFORE_SUBMIT',
          health,
          intents: [],
          residualExposureEth: this.blockedResidualExposureEth,
          settledReservationMarginUsd: null,
        };
      }
      const leg1Order = await this.submitAndConfirm(firstIntent.request);
      const leg1Filled = new Decimal(leg1Order?.executed_qty || '0');
      if (leg1Filled.isZero()) {
        this.margin.releaseReservation(params.clipId);
        return {
          admitted: true,
          blockReason: leg1Order ? null : 'SHADOW_PRIMARY_ORDER_REJECTED',
          health,
          intents,
          residualExposureEth: '0',
          settledReservationMarginUsd: '0',
        };
      }

      const currentDepth = this.depthGate?.evaluate(
        Math.max(params.atMs, Number(leg1Order?.update_time || '0')),
        params.qtyEth,
      );
      const interrupted = currentDepth !== undefined
        && (!currentDepth.allowNewRisk || currentDepth.connGen !== initialDepth?.connGen);
      if (interrupted) this.openingBlockReason = 'SHADOW_INTERRUPTION_RECOVERY_PENDING';
      const hedgeQty = roundDecimalToStep(leg1Filled, hedgeIntent.lotSize, 'down');
      const hedgeRule = catalog.crossexRules.find((rule) => rule.symbol === hedgeIntent.symbol)!;
      const hedgeOrder = !interrupted && hedgeQty.gte(hedgeRule.minSize)
        && (!hedgeRule.minNotional || hedgeQty.mul(hedgeIntent.referenceBookPrice).gte(hedgeRule.minNotional))
        ? await this.submitAndConfirm({ ...hedgeIntent.request, qty: hedgeQty.toString() })
        : null;
      const leg2Filled = new Decimal(hedgeOrder?.executed_qty || '0');
      let residual = leg1Filled.minus(leg2Filled);

      if (residual.gt(0)) {
        const flattenSide = firstIntent.request.side === 'BUY' ? 'SELL' : 'BUY';
        const flattenBook = firstIntent.venue === 'BINANCE' ? health.bnView : health.hlView;
        const flattenPrice = flattenSide === 'SELL' ? flattenBook.bestBid![0] : flattenBook.bestAsk![0];
        const flattenRule = catalog.crossexRules.find((rule) => rule.symbol === firstIntent.symbol)!;
        const flattenQty = roundDecimalToStep(residual, firstIntent.lotSize, 'down');
        if (flattenQty.gte(flattenRule.minSize)
          && (!flattenRule.minNotional || flattenQty.mul(flattenPrice).gte(flattenRule.minNotional))) {
          const flattenIntent = buildCrossExShadowOrderIntent({
            intentId: `${params.clipId}-flatten`,
            symbol: firstIntent.request.symbol as 'BINANCE_FUTURE_ETH_USDT' | 'HYPERLIQUID_FUTURE_ETH_USDC',
            side: flattenSide,
            semantics: 'PROTECTIVE_LIMIT_IOC',
            qtyEth: flattenQty.toString(),
            referencePrice: flattenPrice,
            protectiveSlippageBps: params.protectiveSlippageBps ?? '25',
            reduceOnly: true,
            catalog,
            decisionTs: params.atMs,
          });
          intents.push(flattenIntent);
          const flattenOrder = await this.submitAndConfirm(flattenIntent.request);
          residual = residual.minus(flattenOrder?.executed_qty || '0');
        }
      }

      const reconciliation = interrupted ? this.margin.reconcileAfterRestart({
        openRemoteOrderIds: (await this.gateway.queryOpenOrders()).map((order) => order.order_id),
        exchangePositions: await this.gateway.queryPositions(),
        expectedPositionsBySymbol: baselinePositions,
      }) : undefined;
      const blockReason = !residual.isZero() ? 'SHADOW_RESIDUAL_EXPOSURE'
        : reconciliation?.safeToResumeOpening === false ? 'SHADOW_POSITION_RECONCILIATION_FAILED' : null;
      if (blockReason || interrupted) {
        this.openingBlockReason = blockReason;
        this.blockedResidualExposureEth = residual.abs().toString();
      }
      const plannedQty = Decimal.min(firstIntent.request.qty!, hedgeIntent.request.qty!);
      const filledRatio = leg2Filled.div(plannedQty).toString();
      const reservedMarginUsd = blockReason
        ? reservationRes.reservation.reservedMarginUsd
        : this.margin.settleReservation(params.clipId, filledRatio)?.reservedMarginUsd ?? '0';
      return {
        admitted: true,
        blockReason,
        health,
        intents,
        residualExposureEth: residual.abs().toString(),
        settledReservationMarginUsd: reservedMarginUsd,
        ...(reconciliation ? { interruptionRecovery: {
          confirmedOpeningQtyEth: leg1Filled.toString(),
          repairedQtyEth: leg1Filled.minus(residual).toString(),
          needsManualIntervention: blockReason !== null,
          reconciliation,
        } } : {}),
      };
    } catch (error) {
      this.openingBlockReason = 'SHADOW_ORDER_STATE_UNCONFIRMED';
      throw error;
    }
  }

  private async submitAndConfirm(request: CrossExOrderRequest): Promise<GateCrossExOrder | null> {
    let orderId: string;
    try {
      ({ order_id: orderId } = await this.gateway.createOrder(SHADOW_CREDENTIALS, request));
    } catch (error) {
      if (!(error instanceof GateApiError)) throw error;
      if (error.statusCode === 400) return null;
      if (error.statusCode !== 504 || !request.text) throw error;
      orderId = request.text;
    }
    let order = await this.gateway.queryOrder(SHADOW_CREDENTIALS, orderId);
    if (['NEW', 'OPEN', 'PARTIALLY_FILLED'].includes(order.state)) {
      await this.gateway.cancelOrder(SHADOW_CREDENTIALS, order.order_id);
      order = await this.gateway.queryOrder(SHADOW_CREDENTIALS, order.order_id);
    }
    if (!['FILLED', 'CANCELLED'].includes(order.state)) {
      throw new Error(`Shadow order ${order.order_id} has unconfirmed state ${order.state}`);
    }
    return order;
  }
}

/**
 * Independent funding-rate shadow simulator per Section 1.2 & Section 21.4: enters & exits using
 * only point-in-time visible predicted funding rates (`funding_pred`) and compares holding-to-next
 * settlement EV vs immediate close EV, while settling realized cashflows strictly from actual
 * `funding_settled` records.
 */
export function evaluateFundingStrategyPathComparison(params: {
  qtyEth: string;
  direction: 'LONG_BN_SHORT_HL' | 'LONG_HL_SHORT_BN';
  bnPred: FundingPredictionRecorded;
  hlPred: FundingPredictionRecorded;
  decisionTs: number;
  holdUntilTs: number;
  fxRate: string;
  currentCloseSpreadCostUsd: string;
  projectedNextCloseSpreadCostUsd: string;
  borrowingCostPerHourUsd: string;
  settledDuringHold?: readonly FundingSettledRecorded[];
}): {
  predictedNetNextPeriodUsd: string;
  holdEvUsd: string;
  closeNowEvUsd: string;
  decision: 'HOLD' | 'EXIT';
  realizedSettledFundingUsd: string;
} {
  if (!Number.isSafeInteger(params.decisionTs) || !Number.isSafeInteger(params.holdUntilTs)
    || params.holdUntilTs < params.decisionTs) {
    throw new RangeError('Funding hold window must use ordered millisecond timestamps');
  }
  const qty = new Decimal(params.qtyEth);
  const bnIsLong = params.direction === 'LONG_BN_SHORT_HL';
  const bnSign = bnIsLong ? -1 : 1;
  const hlSign = bnIsLong ? 1 : -1;

  // Each point-in-time prediction covers its next announced settlement.
  const includesSettlement = (prediction: FundingPredictionRecorded): boolean =>
    prediction.recvTs <= params.decisionTs
    && prediction.nextFundingTime !== null
    && prediction.nextFundingTime > params.decisionTs
    && prediction.nextFundingTime <= params.holdUntilTs;
  const bnFundingUsd = includesSettlement(params.bnPred)
    ? qty.mul(params.bnPred.markPrice).mul(params.bnPred.fundingRate).mul(bnSign)
    : new Decimal(0);
  const hlFundingUsd = includesSettlement(params.hlPred)
    ? qty.mul(params.hlPred.indexOrOraclePrice).mul(params.hlPred.fundingRate).mul(params.fxRate).mul(hlSign)
    : new Decimal(0);

  const borrowingCostUsd = new Decimal(params.borrowingCostPerHourUsd)
    .mul(params.holdUntilTs - params.decisionTs).div(3_600_000);
  const predictedNet = bnFundingUsd.plus(hlFundingUsd).minus(borrowingCostUsd);
  const closeNowEv = new Decimal(params.currentCloseSpreadCostUsd).negated();
  const holdEv = predictedNet.minus(params.projectedNextCloseSpreadCostUsd);

  let settledSum = new Decimal(0);
  for (const s of params.settledDuringHold ?? []) {
    if (s.isHistoricalBackfill) continue;
    if (s.venue === 'BINANCE') {
      settledSum = settledSum.plus(
        qty.mul(s.markPrice ?? params.bnPred.markPrice).mul(s.fundingRate).mul(bnSign),
      );
    } else {
      settledSum = settledSum.plus(
        qty
          .mul(s.nearestOraclePriceUsdc ?? params.hlPred.indexOrOraclePrice)
          .mul(s.fundingRate)
          .mul(s.nearestFxUsdcUsdt ?? params.fxRate)
          .mul(hlSign),
      );
    }
  }

  return {
    predictedNetNextPeriodUsd: predictedNet.toDecimalPlaces(8).toString(),
    holdEvUsd: holdEv.toDecimalPlaces(8).toString(),
    closeNowEvUsd: closeNowEv.toDecimalPlaces(8).toString(),
    decision: holdEv.gt(closeNowEv) ? 'HOLD' : 'EXIT',
    realizedSettledFundingUsd: settledSum.toDecimalPlaces(8).toString(),
  };
}

export function extractLatestComparableFromCxRaw(ev: RecordedMarketEvent): {
  symbol: string;
  bidPrice: string | null;
  askPrice: string | null;
  recvTs: number;
} | null {
  if (ev.type !== 'cx_raw' || ev.channel !== 'ticker') return null;
  const bid = typeof ev.payload.highest_bid === 'string' ? ev.payload.highest_bid : null;
  const ask = typeof ev.payload.lowest_ask === 'string' ? ev.payload.lowest_ask : null;
  return { symbol: ev.symbol, bidPrice: bid, askPrice: ask, recvTs: ev.recvTs };
}
