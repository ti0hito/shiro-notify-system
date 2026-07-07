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
  type: "live" | "upload" | "short";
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
}

// User-Agents reais para evitar bloqueio do YouTube na Vercel
const RSS_USER_AGENTS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15",
  "Mozilla/5.0 (X11; Linux x86_64; rv:126.0) Gecko/20100101 Firefox/126.0",
];

/**
 * Busca o RSS Feed do canal e retorna as últimas entradas.
 * GRATUITO — sem quota, sem autenticação.
 */
async function fetchChannelRss(channelId: string): Promise<RssEntry[]> {
  const url = `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`;
  const userAgent = RSS_USER_AGENTS[Math.floor(Math.random() * RSS_USER_AGENTS.length)];

  const res = await fetch(url, {
    headers: {
      "User-Agent": userAgent,
      "Accept": "application/atom+xml, application/xml, text/xml, */*",
      "Accept-Language": "en-US,en;q=0.9",
      "Cache-Control": "no-cache",
    },
    signal: AbortSignal.timeout(15000), // 15s para tolerar latência da Vercel
  });

  if (!res.ok) {
    throw new Error(`[YouTube RSS] Erro ${res.status} ao buscar feed de ${channelId}`);
  }

  const xml = await res.text();
  const entries: RssEntry[] = [];

  // Parser leve de XML sem dependências externas
  const entryRegex = /<entry>([\s\S]*?)<\/entry>/g;
  const videoIdRegex = /<yt:videoId>([^<]+)<\/yt:videoId>/;
  const titleRegex = /<title>([^<]+)<\/title>/;
  const publishedRegex = /<published>([^<]+)<\/published>/;

  let match: RegExpExecArray | null;
  while ((match = entryRegex.exec(xml)) !== null) {
    const entryXml = match[1];
    const videoIdMatch = videoIdRegex.exec(entryXml);
    const titleMatch = titleRegex.exec(entryXml);
    const publishedMatch = publishedRegex.exec(entryXml);

    if (videoIdMatch && titleMatch) {
      entries.push({
        videoId: videoIdMatch[1].trim(),
        title: titleMatch[1].trim(),
        published: publishedMatch?.[1]?.trim() ?? new Date().toISOString(),
      });
    }
  }

  return entries;
}

// ─── Confirmar se um vídeo é live ao vivo (1 unit) ──────────────────────────

interface LiveDetails {
  isLiveNow: boolean;
  /** true = live encerrada que virou VOD — deve ser ignorada */
  isVod: boolean;
  viewers: string;
  title: string;
  channelTitle: string;
  channelAvatar: string;
  thumbnail: string;
}

async function getVideoLiveDetails(videoId: string): Promise<LiveDetails | null> {
  const res = await fetch(
    `https://www.googleapis.com/youtube/v3/videos?part=liveStreamingDetails,snippet&id=${encodeURIComponent(videoId)}&key=${getRandomKey()}`,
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

  return {
    isLiveNow,
    isVod,
    viewers: lsd?.concurrentViewers?.toString() ?? "0",
    title: snippet?.title ?? "",
    channelTitle: snippet?.channelTitle ?? "",
    channelAvatar: "",
    thumbnail: `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`,
  };
}

// ─── Cache de avatar do canal ──────────────────────────────────────────────
const channelAvatarCache = new Map<string, { avatar: string; name: string; expiresAt: number }>();
const AVATAR_CACHE_TTL = 6 * 60 * 60 * 1000; // 6 horas

async function getChannelInfo(channelId: string): Promise<{ avatar: string; name: string }> {
  const cached = channelAvatarCache.get(channelId);
  if (cached && Date.now() < cached.expiresAt) {
    return { avatar: cached.avatar, name: cached.name };
  }

  try {
    const res = await fetch(
      `https://www.googleapis.com/youtube/v3/channels?part=snippet&id=${encodeURIComponent(channelId)}&key=${getRandomKey()}`,
      { signal: AbortSignal.timeout(8000) }
    );

    if (res.ok) {
      const data = (await res.json()) as any;
      const snippet = data.items?.[0]?.snippet;
      const info = {
        avatar: snippet?.thumbnails?.high?.url ?? snippet?.thumbnails?.default?.url ?? "",
        name: snippet?.title ?? "",
      };
      channelAvatarCache.set(channelId, { ...info, expiresAt: Date.now() + AVATAR_CACHE_TTL });
      return info;
    }
  } catch {
    // silencia erros — avatar é cosmético
  }

  return { avatar: "", name: "" };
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
  lastKnownVideoId?: string | null
): Promise<YoutubeVideoInfo | null> {
  // 1. Buscar RSS (gratuito)
  let entries: RssEntry[];
  try {
    entries = await fetchChannelRss(channelId);
  } catch (err) {
    console.error(`[YouTube RSS] Falha ao buscar feed de ${channelId}:`, err);
    return null;
  }

  if (!entries.length) return null;

  // 2. Pegar o vídeo mais recente
  const latest = entries[0];

  // 3. Se é o mesmo que já foi notificado, ignorar
  if (latest.videoId === lastKnownVideoId) {
    return null;
  }

  // 4. Checar se é uma live ao vivo ou VOD (usa 1 unit da API)
  const details = await getVideoLiveDetails(latest.videoId);

  // 4a. Se é um VOD (live que terminou e virou vídeo), pular silenciosamente
  // Retornamos um objeto especial para que o check.ts atualize o lastLiveId sem notificar
  if (details?.isVod) {
    console.log(`[YouTube] ⏭ Pulando VOD (live encerrada): ${latest.videoId} — "${latest.title}"`);
    return {
      videoId: latest.videoId,
      title: latest.title,
      url: `https://www.youtube.com/watch?v=${latest.videoId}`,
      type: "vod" as any, // tipo especial — check.ts vai ignorar a notificação
      isLiveNow: false,
      viewers: "0",
      thumbnail: "",
      channelName: "",
      channelAvatar: "",
    };
  }

  // 5. Buscar avatar do canal (cache 6h — usa 1 unit na 1ª vez)
  const channelInfo = await getChannelInfo(channelId);

  // 6. Detectar tipo do vídeo
  // Shorts geralmente têm menos de 60s, mas não temos duração no RSS.
  // A heurística mais simples é verificar o título ou deixar como "upload" por padrão.
  // O usuário pode configurar separadamente quais tipos notificar.
  let type: "live" | "upload" | "short" = "upload";
  if (details?.isLiveNow) {
    type = "live";
  } else if (
    latest.title.toLowerCase().includes("#shorts") ||
    latest.title.toLowerCase().includes("shorts")
  ) {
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
    thumbnail: `https://i.ytimg.com/vi/${latest.videoId}/maxresdefault.jpg${bust}`,
    channelName: details?.channelTitle || channelInfo.name,
    channelAvatar: channelInfo.avatar ? channelInfo.avatar + bust : "",
  };
}
