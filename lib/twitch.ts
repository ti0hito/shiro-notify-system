/**
 * lib/twitch.ts
 *
 * Detecta se um canal da Twitch está ao vivo usando a API Helix.
 * Sem quota problemática — limite generoso (800 req/min com App Token).
 */

const TWITCH_CLIENT_ID     = process.env.TWITCH_CLIENT_ID!;
const TWITCH_CLIENT_SECRET = process.env.TWITCH_CLIENT_SECRET!;

// ─── Cache de Token ───────────────────────────────────────────────────────────

let cachedToken: string | null = null;
let tokenExpiresAt = 0;

async function getAppToken(): Promise<string> {
  if (cachedToken && Date.now() < tokenExpiresAt) return cachedToken;

  const res = await fetch(
    `https://id.twitch.tv/oauth2/token?client_id=${TWITCH_CLIENT_ID}&client_secret=${TWITCH_CLIENT_SECRET}&grant_type=client_credentials`,
    { method: "POST", signal: AbortSignal.timeout(8000) }
  );

  if (!res.ok) throw new Error(`[Twitch] Falha ao obter token: ${res.status}`);

  const data = (await res.json()) as { access_token: string; expires_in: number };
  cachedToken = data.access_token;
  tokenExpiresAt = Date.now() + (data.expires_in - 60) * 1000;
  return cachedToken;
}

// ─── Cache de Dados do Usuário (avatar, display name — 6h) ───────────────────

interface TwitchUserInfo {
  displayName: string;
  avatar: string;
  /** Imagem de canal offline (a API da Twitch não expõe o banner do perfil) */
  banner: string;
  expiresAt: number;
}

const userCache = new Map<string, TwitchUserInfo>();
const USER_TTL = 6 * 60 * 60 * 1000; // 6 horas

// ─── Tipo de Retorno ──────────────────────────────────────────────────────────

export interface TwitchStreamInfo {
  /** ID único da stream */
  streamId: string;
  /** Nome do streamer */
  streamer: string;
  /** URL do canal */
  url: string;
  /** Título da live */
  title: string;
  /** Jogo/categoria */
  game: string;
  /** Número de espectadores */
  viewers: string;
  /** Avatar do canal */
  avatar: string;
  /** Thumbnail da live */
  thumbnail: string;
  /** Banner do canal (imagem offline) */
  banner: string;
}

// ─── Função Principal ────────────────────────────────────────────────────────

/**
 * Verifica se um canal da Twitch está ao vivo.
 * @returns null se offline, ou TwitchStreamInfo se ao vivo.
 */
export async function checkTwitchChannel(handle: string): Promise<TwitchStreamInfo | null> {
  // Extrair username de URLs (ex: twitch.tv/username)
  const username = handle.match(/twitch\.tv\/([^/?]+)/i)?.[1] ?? handle;

  const token   = await getAppToken();
  const headers = {
    "Client-ID":     TWITCH_CLIENT_ID,
    "Authorization": `Bearer ${token}`,
  };

  // Stream status — sempre fresco (não cacheável — precisa ser tempo real)
  const streamRes = await fetch(
    `https://api.twitch.tv/helix/streams?user_login=${encodeURIComponent(username)}`,
    { headers, signal: AbortSignal.timeout(8000) }
  );

  if (!streamRes.ok) {
    throw new Error(`[Twitch] Erro na API /streams: ${streamRes.status}`);
  }

  const streamData = (await streamRes.json()) as any;
  const stream     = streamData.data?.[0];

  // Canal offline
  if (!stream || stream.type !== "live") return null;

  // User info — cache 6h
  let ui = userCache.get(username);
  if (!ui || Date.now() > ui.expiresAt) {
    const userRes = await fetch(
      `https://api.twitch.tv/helix/users?login=${encodeURIComponent(username)}`,
      { headers, signal: AbortSignal.timeout(8000) }
    );
    const user = userRes.ok ? ((await userRes.json()) as any).data?.[0] : null;

    ui = {
      displayName: user?.display_name || stream.user_name || username,
      avatar:      user?.profile_image_url ?? "",
      banner:      user?.offline_image_url ?? "",
      expiresAt:   Date.now() + USER_TTL,
    };
    userCache.set(username, ui);
  }

  const bust = `?t=${Date.now()}`;

  return {
    streamId:  stream.id,
    streamer:  ui.displayName,
    url:       `https://twitch.tv/${username}`,
    title:     stream.title     || "Live",
    game:      stream.game_name || "Just Chatting",
    viewers:   stream.viewer_count?.toString() ?? "0",
    avatar:    ui.avatar ? ui.avatar + bust : "",
    banner:    ui.banner || "",
    thumbnail: stream.thumbnail_url
      ? stream.thumbnail_url.replace("{width}", "1280").replace("{height}", "720") + bust
      : "",
  };
}
