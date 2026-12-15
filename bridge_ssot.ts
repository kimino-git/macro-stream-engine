import { createInterface } from "node:readline";

const MIN_CHANGE_ONLY = process.env.MIN_CHANGE_ONLY === "1";

interface CrossQuoteEvent {
  type: "CROSS_QUOTE";
  ts: number;
  symbol: string;
  triggerBroker: string;
  bestBid: { broker: string; price: number };
  bestAsk: { broker: string; price: number };
  crossSpread: number;
  brokers: Record<string, { bid: number; ask: number; spread: number }>;
}

// ~/ssot-anchor/01_EXTRACT/adapter.ts の BrokerRawTick に完全準拠
interface BrokerRawTick {
  readonly src?: string;
  readonly symbol: string;
  readonly price: number;
  readonly bidSize?: number;
  readonly askSize?: number;
  readonly tradeVol?: number;
  readonly corrScore?: number;
  readonly aggressiveSide?: "LIQ_CASCADE" | "INSTITUTIONAL" | "HEDGE" | "RETAIL";
  readonly sessionOverride?: string;
  readonly deadlineMs?: number;
}

const lastPriceBySymbol = new Map<string, number>();

function mapSymbolAlias(sym: string): string {
  // adapter.ts 側の標準表記に合わせる変換（例: USTEC -> US100）
  if (sym === "USTEC" || sym === "NAS100") return "US100";
  return sym;
}

async function main() {
  const rl = createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let ev: CrossQuoteEvent;
    try {
      ev = JSON.parse(trimmed);
    } catch {
      continue;
    }

    if (ev.type !== "CROSS_QUOTE") continue;

    const symbol = mapSymbolAlias(ev.symbol);
    const price = Number(((ev.bestBid.price + ev.bestAsk.price) / 2).toFixed(6));

    if (MIN_CHANGE_ONLY) {
      const prev = lastPriceBySymbol.get(symbol);
      if (prev === price) continue;
    }

    const prevPrice = lastPriceBySymbol.get(symbol) ?? price;
    const delta = Math.abs(price - prevPrice);
    lastPriceBySymbol.set(symbol, price);

    const brokerEntries = Object.values(ev.brokers);
    const brokerCount = brokerEntries.length;

    // 3社間の価格一致度から相関スコア (0.0 ~ 1.0) を算出
    const avgSpread =
      brokerCount > 0
        ? brokerEntries.reduce((acc, b) => acc + b.spread, 0) / brokerCount
        : 0.0001;
    const gapRatio = avgSpread > 0 ? Math.abs(ev.crossSpread) / avgSpread : 0;
    const corrScore = Number(Math.max(0, Math.min(1, 1 - gapRatio * 0.25)).toFixed(3));

    // スプレッド乖離と価格変動からフロー属性を分類
    let aggressiveSide: BrokerRawTick["aggressiveSide"] = "RETAIL";
    if (ev.crossSpread < 0) {
      aggressiveSide = "LIQ_CASCADE";
    } else if (delta > 0 && brokerCount >= 3 && corrScore >= 0.85) {
      aggressiveSide = "INSTITUTIONAL";
    }

    const tick: BrokerRawTick = {
      src: "CTRADER",
      symbol,
      price,
      corrScore,
      aggressiveSide,
    };

    process.stdout.write(`${JSON.stringify(tick)}\n`);
  }
}

main().catch((err) => {
  console.error("[BRIDGE_FATAL]", err);
  process.exit(1);
});
