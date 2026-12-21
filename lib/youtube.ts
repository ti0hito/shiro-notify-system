/**
 * lib/youtube.ts
 *
 * Detecta lives, uploads e shorts de um canal do YouTube usando:
 * 1. RSS Feed (gratuito, sem quota) — para checar novos vídeos
 * 2. YouTube Data API v3 videos?part=liveStreamingDetails (1 unit) — apenas para confirmar se uma live ainda está ao vivo
 * 3. YouTube Data API v3 channels?forHandle (1 unit, UMA VEZ por handle) — para resolver handle → channelId
 */

const YOUTUBE_API_KEYS = (process.env.YOUTUBE_API_KEYS || process.env.YOUTUBE_API_KEY || "")
  .split(",")
  .map((k) => k.trim())
  .filter(Boolean);

function getRandomKey(): string {
  if (YOUTUBE_API_KEYS.length === 0) return "";
  return YOUTUBE_API_KEYS[Math.floor(Math.random() * YOUTUBE_API_KEYS.length)];
}

// ─── TTL de Cache do ChannelId ────────────────────────────────────────────────
// Ficará salvo no MongoDB no próprio documento liveAlert.
// Mas também mantemos um cache em memória para o tempo de vida do processo (warm starts).
const channelIdMemoryCache = new Map<string, { channelId: string; expiresAt: number }>();
const CHANNEL_ID_CACHE_TTL = 7 * 24 * 60 * 60 * 1000; // 7 dias

// ─── Tipos ───────────────────────────────────────────────────────────────────

export interface YoutubeVideoInfo {
  /** ID único do vídeo/live */
  videoId: string;
  /** Título do vídeo */
  title: string;
  /** URL do vídeo */
  url: string;
  /** Tipo detectado */
  type: "live" | "upload" | "short" | "vod";
  /** true se a live estiver acontecendo agora */
  isLiveNow: boolean;
  /** Número de espectadores (apenas para lives ao vivo) */
  viewers: string;
  /** Thumbnail do vídeo */
  thumbnail: string;
  /** Nome do canal */
  channelName: string;
  /** Avatar do canal (URL) */
  channelAvatar: string;
  /** Banner do canal (brandingSettings) */
  channelBanner?: string;
  /** Data de publicação ISO (para evitar regressão por cache antigo do RSS) */
  publishedAt?: string;
}

// ─── Resolver Handle → ChannelId ─────────────────────────────────────────────

/**
 * Resolve um handle/URL do YouTube para um channelId (UC...).
 * Usa cache em memória primeiro, depois tenta o banco (via parâmetro cachedId),
 * e por último faz uma chamada à API (1 unit).
 *
 * @param handle   Handle do canal (ex: "@handle", "youtube.com/channel/UC...", "UC...")
 * @param cachedId ChannelId salvo no banco (se existir)
 */
export async function resolveYoutubeChannelId(
  handle: string,
  cachedId?: string | null
): Promise<string | null> {
  // 1. Se já é um channelId válido, retorna direto
  if (handle.startsWith("UC") && !handle.includes("/")) {
    return handle;
  }

  // 2. Extrai channelId de URLs do tipo youtube.com/channel/UC...
  const channelUrlMatch = handle.match(/youtube\.com\/channel\/(UC[^/?]+)/);
  if (channelUrlMatch) return channelUrlMatch[1];

  // 3. Cache em memória (warm start)
  const memCached = channelIdMemoryCache.get(handle);
  if (memCached && Date.now() < memCached.expiresAt) {
    return memCached.channelId;
  }

  // 4. Cache do banco de dados (passado como parâmetro)
  if (cachedId) {
    channelIdMemoryCache.set(handle, { channelId: cachedId, expiresAt: Date.now() + CHANNEL_ID_CACHE_TTL });
    return cachedId;
  }

  // 5. Fallback: chamar a API (gasta 1 unit — só acontece na primeira vez)
  try {
    // Extrair @handle da string (suporta @handle, youtube.com/@handle, etc.)
    const rawHandle = handle.match(/(?:youtube\.com\/)?@?([^/?&#\s]+)/)?.[1] ?? handle;

    // Tentar por forHandle (mais preciso para handles com @)
    const forHandleRes = await fetch(
      `https://www.googleapis.com/youtube/v3/channels?part=id,snippet&forHandle=${encodeURIComponent(rawHandle)}&key=${getRandomKey()}`
    );

    if (forHandleRes.ok) {
      const data = (await forHandleRes.json()) as any;
      const channelId = data.items?.[0]?.id as string | undefined;
      if (channelId) {
        channelIdMemoryCache.set(handle, { channelId, expiresAt: Date.now() + CHANNEL_ID_CACHE_TTL });
        console.log(`[YouTube] Resolvido handle "${handle}" → channelId: ${channelId} (API forHandle, 1 unit)`);
        return channelId;
      }
    }

    // Fallback: busca por nome (mais caro — 100 units — só se forHandle falhar)
    console.warn(`[YouTube] forHandle falhou para "${handle}", tentando search (100 units)...`);
    const searchRes = await fetch(
      `https://www.googleapis.com/youtube/v3/search?part=snippet&type=channel&q=${encodeURIComponent(rawHandle)}&maxResults=1&key=${getRandomKey()}`
    );

    if (!searchRes.ok) {
      if (searchRes.status === 403) {
        console.error(`[YouTube] Quota excedida ao buscar channelId de "${handle}". Pulando.`);
      } else {
        console.error(`[YouTube] Erro ${searchRes.status} ao buscar channelId de "${handle}".`);
      }
      return null;
    }

    const searchData = (await searchRes.json()) as any;
    const channelId = searchData.items?.[0]?.id?.channelId as string | undefined;
    if (channelId) {
      channelIdMemoryCache.set(handle, { channelId, expiresAt: Date.now() + CHANNEL_ID_CACHE_TTL });
      console.log(`[YouTube] Resolvido handle "${handle}" → channelId: ${channelId} (API search, 100 units)`);
      return channelId;
    }

    return null;
  } catch (err) {
    console.error(`[YouTube] Erro ao resolver channelId de "${handle}":`, err);
    return null;
  }
}

// ─── RSS Feed Parser ──────────────────────────────────────────────────────────

interface RssEntry {
  videoId: string;
  title: string;
  published: string; // ISO date string
  thumbnailUrl: string;
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

/**
 * Busca os vídeos mais recentes do canal via RSS Feed gratuito (0 units de quota).
 */
async function fetchLatestVideoViaRss(channelId: string): Promise<RssEntry[]> {
  const rssUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`;
  const res = await fetch(rssUrl, {
    headers: {
      "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    },
    signal: AbortSignal.timeout(8000),
  });

  if (!res.ok) {
    throw new Error(`[YouTube RSS] Erro ${res.status} ao buscar feed de ${channelId}`);
  }

  const xml = await res.text();
  if (!xml.includes("<feed")) {
    throw new Error(`[YouTube RSS] Resposta inválida para ${channelId}`);
  }

  const entryMatch = /<entry>([\s\S]*?)<\/entry>/.exec(xml);
  if (!entryMatch) return [];

  const entryXml = entryMatch[1];
  const videoId = /<yt:videoId>([^<]+)<\/yt:videoId>/.exec(entryXml)?.[1]?.trim();
  const rawTitle = /<title>([^<]*)<\/title>/.exec(entryXml)?.[1]?.trim() ?? "";
  const published = /<published>([^<]+)<\/published>/.exec(entryXml)?.[1]?.trim() ?? "";
  const thumbUrl =
    /<media:thumbnail[^>]+url="([^"]+)"/.exec(entryXml)?.[1]?.trim() ||
    (videoId ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` : "");

  if (!videoId) return [];

  return [{
    videoId,
    title: decodeXmlEntities(rawTitle),
    published,
    thumbnailUrl: thumbUrl,
  }];
}

/**
 * Busca o vídeo mais recente usando a API Oficial (1 unit) como fallback caso o RSS falhe.
 * Todo canal (UC...) possui uma playlist de envios com o mesmo ID, trocando apenas para (UU...).
 */
async function fetchLatestVideoViaApi(channelId: string): Promise<RssEntry[]> {
  // Converte UC... para UU...
  const uploadsPlaylistId = channelId.replace(/^UC/, "UU");
  const url = `https://www.googleapis.com/youtube/v3/playlistItems?part=snippet&playlistId=${encodeURIComponent(uploadsPlaylistId)}&maxResults=1&key=${getRandomKey()}`;

  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });

  if (!res.ok) {
    throw new Error(`[YouTube API] Erro ${res.status} ao buscar uploads playlist de ${channelId}`);
  }

  const data = await res.json() as any;
  const item = data.items?.[0];

  if (!item) return [];
  
  const t = item.snippet.thumbnails;
  const bestThumb = t?.maxres?.url || t?.standard?.url || t?.high?.url || t?.medium?.url || t?.default?.url || `https://i.ytimg.com/vi/${item.snippet.resourceId.videoId}/hqdefault.jpg`;

  return [{
    videoId: item.snippet.resourceId.videoId,
    title: item.snippet.title,
    published: item.snippet.publishedAt,
    thumbnailUrl: bestThumb,
  }];
}

/**
 * Tenta RSS primeiro (0 units); se falhar, faz fallback para a API oficial (1 unit).
 */
async function fetchLatestVideo(channelId: string): Promise<RssEntry[]> {
  try {
    return await fetchLatestVideoViaRss(channelId);
  } catch (rssErr: any) {
    console.warn(`[YouTube] RSS falhou para ${channelId} (${rssErr?.message ?? rssErr}), usando fallback API...`);
    return await fetchLatestVideoViaApi(channelId);
  }
}

// ─── Confirmar se um vídeo é live ao vivo (1 unit) ──────────────────────────

interface LiveDetails {
  isLiveNow: boolean;
  /** true = live encerrada que virou VOD — deve ser ignorada */
  isVod: boolean;
  /** "upcoming" = live agendada ainda não iniciada, "live" = ao vivo, "none" = vídeo normal */
  liveBroadcastContent: "upcoming" | "live" | "none";
  /** Duração em segundos (via contentDetails.duration) */
  durationSeconds?: number;
  viewers: string;
  title: string;
  channelTitle: string;
  channelAvatar: string;
  /** Banner do canal (brandingSettings) */
  channelBanner?: string;
  thumbnail: string;
}

function parseIsoDurationSeconds(iso?: string): number | undefined {
  if (!iso) return undefined;
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i.exec(iso);
  if (!m) return undefined;
  const hours = Number(m[1] || 0);
  const mins = Number(m[2] || 0);
  const secs = Number(m[3] || 0);
  return hours * 3600 + mins * 60 + secs;
}

/**
 * Verifica se um vídeo do YouTube é um Short.
 * Primário: HEAD em /shorts/{id} sem seguir redirects (200 = Short, 303 = vídeo normal).
 * Fallback: título contendo "shorts" ou duração <= 60s.
 */
async function isYoutubeShort(videoId: string, title: string, durationSeconds?: number): Promise<boolean> {
  try {
    const res = await fetch(`https://www.youtube.com/shorts/${encodeURIComponent(videoId)}`, {
      method: "HEAD",
      redirect: "manual",
      signal: AbortSignal.timeout(4000),
    });
    if (res.status === 200) return true;
    if (res.status >= 300 && res.status < 400) return false;
  } catch {
    // Fallback abaixo caso o endpoint /shorts falhe ou sofra timeout
  }

  const lowerTitle = title.toLowerCase();
  if (lowerTitle.includes("#shorts") || lowerTitle.includes("shorts")) {
    return true;
  }
  return durationSeconds !== undefined && durationSeconds <= 60;
}

async function getVideoLiveDetails(videoId: string): Promise<LiveDetails | null> {
  const res = await fetch(
    `https://www.googleapis.com/youtube/v3/videos?part=liveStreamingDetails,snippet,contentDetails&id=${encodeURIComponent(videoId)}&key=${getRandomKey()}`,
    { signal: AbortSignal.timeout(8000) }
  );

  if (!res.ok) {
    console.warn(`[YouTube] Erro ${res.status} ao buscar detalhes do vídeo ${videoId}`);
    return null;
  }

  const data = (await res.json()) as any;
  const item = data.items?.[0];
  if (!item) return null;

  const lsd = item.liveStreamingDetails;
  const snippet = item.snippet;

  // isLiveNow = tem liveStreamingDetails E não tem actualEndTime (ainda está ao vivo)
  const isLiveNow = !!lsd && !lsd.actualEndTime && !!lsd.actualStartTime;
  // isVod = tinha uma live mas ela já terminou (actualEndTime preenchido)
  const isVod = !!lsd && !!lsd.actualEndTime;
  // liveBroadcastContent: "upcoming" | "live" | "none"
  const liveBroadcastContent: "upcoming" | "live" | "none" =
    snippet?.liveBroadcastContent ?? "none";

  const t = snippet?.thumbnails;
  const bestThumb = t?.maxres?.url || t?.standard?.url || t?.high?.url || t?.medium?.url || t?.default?.url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

  return {
    isLiveNow,
    isVod,
    liveBroadcastContent,
    durationSeconds: parseIsoDurationSeconds(item.contentDetails?.duration),
    viewers: lsd?.concurrentViewers?.toString() ?? "0",
    title: snippet?.title ?? "",
    channelTitle: snippet?.channelTitle ?? "",
    channelAvatar: "",
    thumbnail: bestThumb,
  };
}

// ─── Cache de avatar do canal ──────────────────────────────────────────────
const channelAvatarCache = new Map<string, { avatar: string; name: string; banner: string; expiresAt: number }>();
const AVATAR_CACHE_TTL = 6 * 60 * 60 * 1000; // 6 horas

async function getChannelInfo(channelId: string): Promise<{ avatar: string; name: string; banner: string }> {
  const cached = channelAvatarCache.get(channelId);
  if (cached && Date.now() < cached.expiresAt) {
    return { avatar: cached.avatar, name: cached.name, banner: cached.banner };
  }

  try {
    const res = await fetch(
      `https://www.googleapis.com/youtube/v3/channels?part=snippet,brandingSettings&id=${encodeURIComponent(channelId)}&key=${getRandomKey()}`,
      { signal: AbortSignal.timeout(8000) }
    );

    if (res.ok) {
      const data = (await res.json()) as any;
      const snippet = data.items?.[0]?.snippet;
      const bannerUrl = data.items?.[0]?.brandingSettings?.image?.bannerExternalUrl;
      const info = {
        // Sem tamanho na URL o Google devolve uma imagem pequena; =w1280 pede a versão larga
        banner: bannerUrl ? `${bannerUrl}=w1280` : "",
        avatar: snippet?.thumbnails?.high?.url ?? snippet?.thumbnails?.default?.url ?? "",
        name: snippet?.title ?? "",
      };
      channelAvatarCache.set(channelId, { ...info, expiresAt: Date.now() + AVATAR_CACHE_TTL });
      return info;
    }
  } catch {
    // silencia erros — avatar é cosmético
  }

  return { avatar: "", name: "", banner: "" };
}

// ─── Função Principal ────────────────────────────────────────────────────────

/**
 * Verifica se um canal do YouTube postou algo novo (live, upload ou short)
 * desde o último videoId registrado.
 *
 * @param channelId         ID do canal (UC...)
 * @param lastKnownVideoId  Último videoId já notificado (salvo no banco)
 *
 * @returns null se nada novo, ou um objeto YoutubeVideoInfo com o conteúdo novo
 */
export async function checkYoutubeChannel(
  channelId: string,
  lastKnownVideoId?: string | null,
  knownVideoIds?: Set<string>,
  lastPublishedAt?: Date | null
): Promise<YoutubeVideoInfo | null> {
  // 1. Buscar RSS (gratuito, 0 units) com fallback para API
  let entries: RssEntry[];
  try {
    entries = await fetchLatestVideo(channelId);
  } catch (err) {
    console.error(`[YouTube] Falha ao buscar latest video de ${channelId}:`, err);
    return null;
  }

  if (!entries.length) return null;

  // 2. Pegar o vídeo mais recente
  const latest = entries[0];

  // 3. Se é o mesmo que já foi notificado (ou está no histórico recente), ignorar
  if (latest.videoId === lastKnownVideoId || knownVideoIds?.has(latest.videoId)) {
    return null;
  }

  // 3a. Proteção contra cache antigo do RSS: nunca regredir para um vídeo mais antigo
  // do que o último vídeo já notificado.
  if (lastPublishedAt && latest.published) {
    const publishedMs = Date.parse(latest.published);
    if (Number.isFinite(publishedMs) && publishedMs <= lastPublishedAt.getTime()) {
      console.warn(
        `[YouTube] ⏪ Ignorando cache antigo do RSS para ${channelId}: ${latest.videoId} (${latest.published}) <= último notificado (${lastPublishedAt.toISOString()})`
      );
      return null;
    }
  }

  // 4. Checar se é uma live ao vivo ou VOD (usa 1 unit da API)
  const details = await getVideoLiveDetails(latest.videoId);

  // 4a. Live agendada ainda não iniciada — ignorar SEM salvar o ID.
  // Quando a live começar de verdade, o mesmo videoId será detectado novamente
  // e notificado corretamente como "live".
  if (details?.liveBroadcastContent === "upcoming") {
    console.log(`[YouTube] ⏳ Live agendada (upcoming), aguardando início: ${latest.videoId} — "${latest.title}"`);
    return null;
  }

  // 4b. Se é um VOD (live que terminou e virou vídeo), retornar objeto especial
  // A decisão de notificar ou apenas atualizar o lastLiveId será do check.ts
  if (details?.isVod) {
    console.log(`[YouTube] 🎬 VOD detectado (live encerrada): ${latest.videoId} — "${latest.title}"`);
    return {
      videoId: latest.videoId,
      title: latest.title,
      url: `https://www.youtube.com/watch?v=${latest.videoId}`,
      type: "vod",
      isLiveNow: false,
      viewers: "0",
      thumbnail: "",
      channelName: "",
      channelAvatar: "",
      publishedAt: latest.published,
    };
  }

  // 5. Buscar avatar do canal (cache 6h — usa 1 unit na 1ª vez)
  const channelInfo = await getChannelInfo(channelId);

  // 6. Detectar tipo do vídeo
  let type: "live" | "upload" | "short" | "vod" = "upload";
  if (details?.isLiveNow) {
    type = "live";
  } else if (await isYoutubeShort(latest.videoId, details?.title || latest.title, details?.durationSeconds)) {
    type = "short";
  }

  const bust = `?t=${Date.now()}`;

  return {
    videoId: latest.videoId,
    title: details?.title || latest.title,
    url: `https://www.youtube.com/watch?v=${latest.videoId}`,
    type,
    isLiveNow: details?.isLiveNow ?? false,
    viewers: details?.viewers ?? "0",
    thumbnail: details?.thumbnail || latest.thumbnailUrl,
    channelName: details?.channelTitle || channelInfo.name,
    channelAvatar: channelInfo.avatar ? channelInfo.avatar + bust : "",
    channelBanner: channelInfo.banner,
    publishedAt: latest.published,
  };
}
