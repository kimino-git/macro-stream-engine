import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

const CLIENT_ID = process.env.CTRADER_CLIENT_ID!;
const CLIENT_SECRET = process.env.CTRADER_CLIENT_SECRET!;
const TOKEN_FILE = process.env.CTRADER_TOKEN_FILE || join(homedir(), ".secret", "vault", "ctrader_tokens.json");

// 有効期限の何秒前にリフレッシュするか（デフォルト: 7日前 = 604800秒）
const REFRESH_MARGIN_SEC = Number(process.env.REFRESH_MARGIN_SEC || 604_800);

if (!CLIENT_ID || !CLIENT_SECRET) {
  console.error("環境変数 CTRADER_CLIENT_ID と CTRADER_CLIENT_SECRET を設定してください。");
  process.exit(1);
}

const TOKEN_ENDPOINT = ["https://", "openapi.", "ctrader.com", "/apps/token"].join("");

interface TokenStore {
  accessToken: string;
  refreshToken: string;
  expiresAt: number; // Unix timestamp (seconds)
  updatedAt: string;
}

function saveTokensAtomic(filePath: string, data: TokenStore) {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const tmpFile = `${filePath}.tmp.${process.pid}`;
  writeFileSync(tmpFile, JSON.stringify(data, null, 2), { encoding: "utf-8", mode: 0o600 });
  renameSync(tmpFile, filePath);
  chmodSync(filePath, 0o600);
}

async function main() {
  const nowSec = Math.floor(Date.now() / 1000);

  // 初回初期化モード（環境変数で初期トークンを渡された場合）
  if (process.env.INIT_ACCESS_TOKEN && process.env.INIT_REFRESH_TOKEN) {
    const initialData: TokenStore = {
      accessToken: process.env.INIT_ACCESS_TOKEN.trim(),
      refreshToken: process.env.INIT_REFRESH_TOKEN.trim(),
      // ポータル手動発行時は約30日(2592000秒)有効と仮定し、即時リフレッシュテストも可能にする
      expiresAt: nowSec + 2_592_000,
      updatedAt: new Date().toISOString(),
    };
    saveTokensAtomic(TOKEN_FILE, initialData);
    console.error(`[INIT] トークンを隔離ボルトへ保存しました: ${TOKEN_FILE}`);
  }

  if (!existsSync(TOKEN_FILE)) {
    console.error(`トークンファイルが見つかりません: ${TOKEN_FILE}`);
    console.error("初回は INIT_ACCESS_TOKEN と INIT_REFRESH_TOKEN を指定して実行してください。");
    process.exit(1);
  }

  const current: TokenStore = JSON.parse(readFileSync(TOKEN_FILE, "utf-8"));
  const remainingSec = current.expiresAt - nowSec;
  const forceRefresh = process.env.FORCE_REFRESH === "1";

  if (!forceRefresh && remainingSec > REFRESH_MARGIN_SEC) {
    const daysLeft = (remainingSec / 86400).toFixed(1);
    console.error(`[SKIP] トークンは有効です（残り約 ${daysLeft} 日）。リフレッシュ不要。`);
    // パイプや eval で使えるよう最新の AccessToken のみを stdout に出力
    console.log(current.accessToken);
    return;
  }

  console.error("[REFRESH] cTrader Open API トークンを更新中...");

  const url = new URL(TOKEN_ENDPOINT);
  url.searchParams.set("grant_type", "refresh_token");
  url.searchParams.set("refresh_token", current.refreshToken);
  url.searchParams.set("client_id", CLIENT_ID);
  url.searchParams.set("client_secret", CLIENT_SECRET);

  const res = await fetch(url.toString(), {
    method: "GET",
    headers: { Accept: "application/json" },
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`HTTP ${res.status}: ${body}`);
  }

  const json = (await res.json()) as {
    accessToken?: string;
    access_token?: string;
    refreshToken?: string;
    refresh_token?: string;
    expiresIn?: number;
    expires_in?: number;
    errorCode?: string;
    description?: string;
  };

  if (json.errorCode) {
    throw new Error(`cTrader Token Error [${json.errorCode}]: ${json.description}`);
  }

  const newAccessToken = json.accessToken || json.access_token;
  const newRefreshToken = json.refreshToken || json.refresh_token;
  const expiresIn = Number(json.expiresIn || json.expires_in || 2_628_000);

  if (!newAccessToken || !newRefreshToken) {
    throw new Error(`不正なレスポンス形式: ${JSON.stringify(json)}`);
  }

  const updated: TokenStore = {
    accessToken: newAccessToken,
    refreshToken: newRefreshToken,
    expiresAt: Math.floor(Date.now() / 1000) + expiresIn,
    updatedAt: new Date().toISOString(),
  };

  // 単一ライターで新しいペアを即座に永続化（古い refreshToken はここで破棄されるため必須）
  saveTokensAtomic(TOKEN_FILE, updated);
  console.error(`[SUCCESS] トークン更新完了（有効期限: ${new Date(updated.expiresAt * 1000).toISOString()}）`);

  // stdout には最新の AccessToken のみを出力
  console.log(updated.accessToken);
}

main().catch((err) => {
  console.error("[FATAL]", err);
  process.exit(1);
});
