import { readFileSync, existsSync } from "node:fs";

const CLIENT_ID = process.env.CTRADER_CLIENT_ID!;
const CLIENT_SECRET = process.env.CTRADER_CLIENT_SECRET!;
const ACCESS_TOKEN = process.env.CTRADER_ACCESS_TOKEN!;

// 購読対象シンボル（カンマ区切りで指定可能。未指定時は主要マクロ銘柄を自動選択）
const TARGET_SYMBOLS = (process.env.TARGET_SYMBOLS || "USDJPY,EURUSD,GBPUSD,XAUUSD,US500,USTEC")
  .split(",")
  .map((s) => s.trim().toUpperCase())
  .filter(Boolean);

if (!CLIENT_ID || !CLIENT_SECRET || !ACCESS_TOKEN) {
  console.error("環境変数 CTRADER_CLIENT_ID, CTRADER_CLIENT_SECRET, CTRADER_ACCESS_TOKEN を設定してください。");
  process.exit(1);
}

if (!existsSync("./symbol_map.json")) {
  console.error("./symbol_map.json が見つかりません。先に bun run build_symbol_map.ts を実行してください。");
  process.exit(1);
}

const WS_URL = ["wss://", "demo.", "ctraderapi.com", ":5035"].join("");
const PRICE_DIVISOR = 100_000; // cTrader Open API Spot価格の標準スケール (10^5)

const PT = {
  HEARTBEAT_EVENT: 51,
  APPLICATION_AUTH_REQ: 2100,
  APPLICATION_AUTH_RES: 2101,
  ACCOUNT_AUTH_REQ: 2102,
  ACCOUNT_AUTH_RES: 2103,
  SUBSCRIBE_SPOTS_REQ: 2127,
  SUBSCRIBE_SPOTS_RES: 2128,
  SPOT_EVENT: 2131,
  ERROR_RES: 2142,
} as const;

interface SymbolMapData {
  accounts: Record<string, { accountId: number; broker: string; login: number }>;
  symbols: Record<string, Record<string, { symbolId: number; rawName: string }>>;
}

interface QuoteState {
  bid: number;
  ask: number;
  ts: number;
}

const mapData: SymbolMapData = JSON.parse(readFileSync("./symbol_map.json", "utf-8"));

// O(1) 逆引きテーブル: "accountId:symbolId" -> { normSymbol, broker }
const lookupTable = new Map<string, { normSymbol: string; broker: string }>();
// 購読リクエスト用: accountId -> number[] (symbolIds)
const subscribePlan = new Map<number, number[]>();

for (const [broker, acc] of Object.entries(mapData.accounts)) {
  subscribePlan.set(acc.accountId, []);
}

let activeSymbolCount = 0;
for (const normSym of TARGET_SYMBOLS) {
  const entry = mapData.symbols[normSym];
  if (!entry) continue;
  activeSymbolCount++;
  for (const [broker, symInfo] of Object.entries(entry)) {
    const acc = mapData.accounts[broker];
    if (!acc) continue;
    lookupTable.set(`${acc.accountId}:${symInfo.symbolId}`, { normSymbol: normSym, broker });
    subscribePlan.get(acc.accountId)!.push(symInfo.symbolId);
  }
}

if (activeSymbolCount === 0) {
  console.error("一致する監視対象シンボルがありません。symbol_map.json のキーを確認してください。");
  process.exit(1);
}

// 銘柄ごと・ブローカーごとの最新クォート状態
const bookState = new Map<string, Map<string, QuoteState>>();

function evaluateSpreadDiff(normSymbol: string, updatedBroker: string, ts: number) {
  const quotes = bookState.get(normSymbol);
  if (!quotes || quotes.size < 2) return;

  let bestBid = -Infinity;
  let bestBidBroker = "";
  let bestAsk = Infinity;
  let bestAskBroker = "";

  const snapshot: Record<string, { bid: number; ask: number; spread: number }> = {};

  for (const [broker, q] of quotes.entries()) {
    if (q.bid > 0 && q.ask > 0) {
      snapshot[broker] = {
        bid: q.bid,
        ask: q.ask,
        spread: Number((q.ask - q.bid).toFixed(6)),
      };
      if (q.bid > bestBid) {
        bestBid = q.bid;
        bestBidBroker = broker;
      }
      if (q.ask < bestAsk) {
        bestAsk = q.ask;
        bestAskBroker = broker;
      }
    }
  }

  if (!bestBidBroker || !bestAskBroker) return;

  // クロスブローカー合成スプレッド（負の値になればブローカー間で裁定乖離が発生）
  const crossSpread = Number((bestAsk - bestBid).toFixed(6));

  const eventRecord = {
    type: "CROSS_QUOTE",
    ts,
    symbol: normSymbol,
    triggerBroker: updatedBroker,
    bestBid: { broker: bestBidBroker, price: bestBid },
    bestAsk: { broker: bestAskBroker, price: bestAsk },
    crossSpread,
    brokers: snapshot,
  };

  // パイプライン連携（sorter / adapter 等）向けに1行JSON（NDJSON）で標準出力
  console.log(JSON.stringify(eventRecord));
}

async function main() {
  const ws = new WebSocket(WS_URL);
  let msgSeq = 0;
  const pending = new Map<string, (msg: any) => void>();

  const sendRpc = (payloadType: number, payload: Record<string, unknown>) => {
    const clientMsgId = `msg_${++msgSeq}`;
    return new Promise<any>((resolve, reject) => {
      pending.set(clientMsgId, (res) => {
        if (res.payloadType === PT.ERROR_RES) {
          reject(new Error(`RPC Error [${res.payload?.errorCode}]: ${res.payload?.description}`));
        } else {
          resolve(res.payload);
        }
      });
      ws.send(JSON.stringify({ clientMsgId, payloadType, payload }));
    });
  };

  ws.onopen = async () => {
    try {
      // 1. アプリケーション認証
      await sendRpc(PT.APPLICATION_AUTH_REQ, {
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
      });

      // 2. 3社すべての口座を単一ソケット上で認証＆一括スポット購読
      for (const [broker, acc] of Object.entries(mapData.accounts)) {
        const symbolIds = subscribePlan.get(acc.accountId) || [];
        if (symbolIds.length === 0) continue;

        await sendRpc(PT.ACCOUNT_AUTH_REQ, {
          ctidTraderAccountId: acc.accountId,
          accessToken: ACCESS_TOKEN,
        });

        await sendRpc(PT.SUBSCRIBE_SPOTS_REQ, {
          ctidTraderAccountId: acc.accountId,
          symbolId: symbolIds,
          subscribeToSpotTimestamp: true,
        });

        console.error(`[SUBSCRIBED] ${broker} (accountId=${acc.accountId}) -> ${symbolIds.length} symbols`);
      }

      // 3. 接続維持用ハートビート（15秒間隔）
      setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ payloadType: PT.HEARTBEAT_EVENT }));
        }
      }, 15_000);
    } catch (err) {
      console.error("Initialization failed:", err);
      process.exit(1);
    }
  };

  ws.onmessage = (event) => {
    const msg = JSON.parse(String(event.data));

    if (msg.clientMsgId && pending.has(msg.clientMsgId)) {
      const resolve = pending.get(msg.clientMsgId)!;
      pending.delete(msg.clientMsgId);
      resolve(msg);
      return;
    }

    if (msg.payloadType === PT.SPOT_EVENT) {
      const p = msg.payload;
      const key = `${p.ctidTraderAccountId}:${p.symbolId}`;
      const meta = lookupTable.get(key);
      if (!meta) return;

      if (!bookState.has(meta.normSymbol)) {
        bookState.set(meta.normSymbol, new Map());
      }
      const symBook = bookState.get(meta.normSymbol)!;
      const prev = symBook.get(meta.broker) || { bid: 0, ask: 0, ts: 0 };

      // SPOT_EVENT は変更があった側（bid または ask の片方だけ）を送ってくる場合があるため直前値を保持
      const bid = p.bid !== undefined ? Number(p.bid) / PRICE_DIVISOR : prev.bid;
      const ask = p.ask !== undefined ? Number(p.ask) / PRICE_DIVISOR : prev.ask;
      const ts = p.timestamp ? Number(p.timestamp) : Date.now();

      symBook.set(meta.broker, { bid, ask, ts });
      evaluateSpreadDiff(meta.normSymbol, meta.broker, ts);
    }
  };

  ws.onclose = (ev) => {
    console.error(`WebSocket closed (code=${ev.code}, reason=${ev.reason})`);
    process.exit(1);
  };

  ws.onerror = (err) => {
    console.error("WebSocket error:", err);
  };
}

main();
