import { writeFileSync } from "node:fs";

const CLIENT_ID = process.env.CTRADER_CLIENT_ID!;
const CLIENT_SECRET = process.env.CTRADER_CLIENT_SECRET!;
const ACCESS_TOKEN = process.env.CTRADER_ACCESS_TOKEN!;

if (!CLIENT_ID || !CLIENT_SECRET || !ACCESS_TOKEN) {
  console.error("環境変数 CTRADER_CLIENT_ID, CTRADER_CLIENT_SECRET, CTRADER_ACCESS_TOKEN を設定してください。");
  process.exit(1);
}

const WS_URL = ["wss://", "demo.", "ctraderapi.com", ":5035"].join("");

const PT = {
  APPLICATION_AUTH_REQ: 2100,
  APPLICATION_AUTH_RES: 2101,
  ACCOUNT_AUTH_REQ: 2102,
  ACCOUNT_AUTH_RES: 2103,
  SYMBOLS_LIST_REQ: 2114,
  SYMBOLS_LIST_RES: 2115,
  GET_ACCOUNTS_BY_TOKEN_REQ: 2149,
  GET_ACCOUNTS_BY_TOKEN_RES: 2150,
  ERROR_RES: 2142,
} as const;

type RpcResolver = (payload: any) => void;

class CTraderCatalogClient {
  private ws!: WebSocket;
  private pending = new Map<string, RpcResolver>();
  private msgCounter = 0;

  async connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(WS_URL);
      this.ws.onopen = () => resolve();
      this.ws.onerror = (err) => reject(err);
      this.ws.onmessage = (event) => {
        const msg = JSON.parse(String(event.data));
        const reqId = msg.clientMsgId;
        if (reqId && this.pending.has(reqId)) {
          const resolver = this.pending.get(reqId)!;
          this.pending.delete(reqId);
          resolver(msg);
        }
      };
    });
  }

  request<T = any>(payloadType: number, payload: Record<string, unknown>): Promise<T> {
    const clientMsgId = `req_${++this.msgCounter}`;
    return new Promise((resolve, reject) => {
      this.pending.set(clientMsgId, (res) => {
        if (res.payloadType === PT.ERROR_RES) {
          reject(new Error(`API Error [${res.payload?.errorCode}]: ${res.payload?.description}`));
        } else {
          resolve(res.payload as T);
        }
      });
      this.ws.send(JSON.stringify({ clientMsgId, payloadType, payload }));
    });
  }

  close() {
    this.ws.close();
  }
}

function normalizeSymbolName(rawName: string): string {
  return rawName
    .toUpperCase()
    .replace(/(\.R|\.PRO|\.ECN|\.RAW|_I|_SB|\+|#)$/g, "")
    .replace(/[^A-Z0-9]/g, "");
}

async function main() {
  const client = new CTraderCatalogClient();
  await client.connect();
  console.log("Connected to cTrader Demo API.");

  await client.request(PT.APPLICATION_AUTH_REQ, {
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
  });

  const { ctidTraderAccount } = await client.request<{ ctidTraderAccount: any[] }>(
    PT.GET_ACCOUNTS_BY_TOKEN_REQ,
    { accessToken: ACCESS_TOKEN }
  );

  const demoAccountsByBroker = new Map<string, { accountId: number; broker: string; login: number }>();
  for (const acc of ctidTraderAccount) {
    if (acc.isLive === false) {
      const broker = String(acc.brokerTitle || acc.brokerName || "unknown").trim();
      if (!demoAccountsByBroker.has(broker)) {
        demoAccountsByBroker.set(broker, {
          accountId: Number(acc.ctidTraderAccountId),
          broker,
          login: Number(acc.traderLogin),
        });
      }
    }
  }

  console.log("検出されたブローカー代表デモ口座:", [...demoAccountsByBroker.values()]);

  const catalogMap = new Map<string, Record<string, { symbolId: number; rawName: string }>>();

  for (const [broker, info] of demoAccountsByBroker.entries()) {
    await client.request(PT.ACCOUNT_AUTH_REQ, {
      ctidTraderAccountId: info.accountId,
      accessToken: ACCESS_TOKEN,
    });

    const { symbol } = await client.request<{ symbol: any[] }>(PT.SYMBOLS_LIST_REQ, {
      ctidTraderAccountId: info.accountId,
      includeArchivedSymbols: false,
    });

    console.log(`[${broker}] 取得銘柄数: ${symbol.length}`);

    for (const s of symbol) {
      if (!s.enabled) continue;
      const norm = normalizeSymbolName(s.symbolName);
      if (!catalogMap.has(norm)) {
        catalogMap.set(norm, {});
      }
      catalogMap.get(norm)![broker] = {
        symbolId: Number(s.symbolId),
        rawName: s.symbolName,
      };
    }
  }

  client.close();

  const targetBrokers = [...demoAccountsByBroker.keys()];
  const commonSymbols: Record<string, Record<string, { symbolId: number; rawName: string }>> = {};

  for (const [normName, brokerEntries] of catalogMap.entries()) {
    const hasAllBrokers = targetBrokers.every((b) => b in brokerEntries);
    if (hasAllBrokers) {
      commonSymbols[normName] = brokerEntries;
    }
  }

  const output = {
    generatedAt: new Date().toISOString(),
    accounts: Object.fromEntries(demoAccountsByBroker),
    totalCommonSymbols: Object.keys(commonSymbols).length,
    symbols: commonSymbols,
  };

  writeFileSync("./symbol_map.json", JSON.stringify(output, null, 2), "utf-8");
  console.log(`\n完了: 3社共通銘柄 ${output.totalCommonSymbols} 銘柄を ./symbol_map.json に保存しました。`);
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
