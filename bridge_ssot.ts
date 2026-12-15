import { createInterface } from "node:readline";

// 変化があったティックのみ通すか（デフォルト: 0 = 全件出力, 1 = 価格変動時のみ出力）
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

// ssot-anchor (01_EXTRACT/adapter) 向け統一 RawSignal スキーマ
interface RawSignal {
  source: string;
  venue: string;
  symbol: string;
  timestamp: number;
  bid: number;
  ask: number;
  mid: number;
  spread: number;
  meta: {
    triggerBroker: string;
    bestBidBroker: string;
    bestAskBroker: string;
    crossSpread: number;
    arbitrageGap: boolean;
    brokerCount: number;
    quotes: Record<string, { bid: number; ask: number; spread: number }>;
  };
}

const lastMidBySymbol = new Map<string, number>();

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

    const mid = Number(((ev.bestBid.price + ev.bestAsk.price) / 2).toFixed(6));

    if (MIN_CHANGE_ONLY) {
      const prevMid = lastMidBySymbol.get(ev.symbol);
      if (prevMid === mid) continue;
      lastMidBySymbol.set(ev.symbol, mid);
    }

    const signal: RawSignal = {
      source: "ctrader_openapi",
      venue: `${ev.bestBid.broker}|${ev.bestAsk.broker}`,
      symbol: ev.symbol,
      timestamp: ev.ts,
      bid: ev.bestBid.price,
      ask: ev.bestAsk.price,
      mid,
      spread: ev.crossSpread,
      meta: {
        triggerBroker: ev.triggerBroker,
        bestBidBroker: ev.bestBid.broker,
        bestAskBroker: ev.bestAsk.broker,
        crossSpread: ev.crossSpread,
        // crossSpread < 0 はブローカー間で買い値より高い売り値が提示されている裁定ギャップ状態
        arbitrageGap: ev.crossSpread < 0,
        brokerCount: Object.keys(ev.brokers).length,
        quotes: ev.brokers,
      },
    };

    // ssot-anchor の adapter / anker / sorter へそのままパイプ渡しする NDJSON 出力
    process.stdout.write(`${JSON.stringify(signal)}\n`);
  }
}

main().catch((err) => {
  console.error("[BRIDGE_FATAL]", err);
  process.exit(1);
});
