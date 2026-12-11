/**
 * lib/notify.ts
 *
 * Constrói o payload Discord (Components v2) para notificações de live/upload/short.
 * Compatível com o formato atual do bot (Components v2 flag).
 *
 * Suporta as seguintes variáveis na mensagem e no embed:
 *   {streamer}   — Nome do streamer/canal
 *   {url}        — URL da live/vídeo
 *   {title}      — Título da live/vídeo
 *   {game}       — Jogo/categoria (Twitch) ou "YouTube" (YouTube)
 *   {viewers}    — Número de espectadores (live) ou "" (upload)
 *   {avatar}     — URL do avatar do canal
 *   {thumbnail}  — URL da thumbnail
 *   {banner}     — Banner do canal (YouTube) ou imagem offline (Twitch)
 *   {live_role}  — Menção ao cargo (@&roleId) se configurado
 */

// Flag de Components v2 do Discord
const IS_COMPONENTS_V2 = 1 << 15;

export interface StreamInfo {
  streamer: string;
  url: string;
  title: string;
  game: string;
  viewers: string;
  avatar: string;
  thumbnail: string;
  banner?: string;
}

export interface AlertConfig {
  platform: "twitch" | "youtube";
  /** Tipo de conteúdo (para personalizar a notificação) */
  contentType?: "live" | "upload" | "short" | "vod";
  message?: string;
  useWebhook?: boolean;
  webhookUrl?: string;
  channelId?: string;
  roleId?: string;
  embed?: {
    title?: string;
    description?: string;
    color?: string;
    /** Imagens configuradas na dashboard (aceitam {avatar}, {thumbnail}...). */
    thumbnailUrl?: string;
    imageUrl?: string;
    /** Linha com o link abaixo da descrição. Padrão: "🔗 {url}". */
    showLink?: boolean;
    linkText?: string;
    /** Botão de link (estilo 5) dentro do card. */
    button?: { enabled?: boolean; label?: string; emoji?: string; target?: string };
  };
}

const DEFAULT_LINK_TEXT = "🔗 {url}";
const MAX_TITLE_LENGTH = 60;

/**
 * Limita o tamanho do título para evitar que quebre o layout do Section (Components v2)
 * ao lado da miniatura no Discord, e evita colchetes abertos que quebrariam links markdown.
 */
function truncateTitle(title: string, maxLength = MAX_TITLE_LENGTH): string {
  const clean = title.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLength) return clean;

  let cut = clean.slice(0, maxLength - 3).trimEnd();
  const lastSpace = cut.lastIndexOf(" ");
  if (lastSpace > Math.floor(maxLength * 0.6)) {
    cut = cut.slice(0, lastSpace).trimEnd();
  }

  // Evita deixar um "[" sem "]" fechando dentro de templates como "[{title}]({url})"
  const lastOpen = cut.lastIndexOf("[");
  const lastClose = cut.lastIndexOf("]");
  if (lastOpen > lastClose && lastOpen > 0) {
    cut = cut.slice(0, lastOpen).trimEnd();
  }

  return `${cut}...`;
}

/** Só envia links http(s) válidos: o Discord recusa a mensagem inteira se um link for inválido. */
function httpUrl(value: string): string | undefined {
  try {
    const u = new URL(value.trim());
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** "😀" ou "<:nome:id>" → emoji da API do Discord. */
function parseEmoji(text?: string): { id?: string; name?: string; animated?: boolean } | undefined {
  const t = text?.trim();
  if (!t) return undefined;
  const m = /^<(a)?:(\w{2,32}):(\d{17,20})>$/.exec(t);
  if (m) return { id: m[3], name: m[2], ...(m[1] ? { animated: true } : {}) };
  return { name: t.slice(0, 32) };
}

// ─── Substituição de Variáveis ────────────────────────────────────────────────

function replaceVars(text: string, info: StreamInfo, roleId?: string): string {
  if (!text) return "";

  const safeTitle = truncateTitle(info.title);

  let result = text
    .replace(/{streamer}/g,  info.streamer)
    .replace(/{url}/g,       info.url)
    .replace(/{title}/g,     safeTitle)
    .replace(/{game}/g,      info.game)
    .replace(/{viewers}/g,   info.viewers)
    .replace(/{avatar}/g,    info.avatar)
    .replace(/{thumbnail}/g, info.thumbnail)
    .replace(/{banner}/g, info.banner ?? "");

  result = roleId
    ? result.replace(/{live_role}/g, `<@&${roleId}>`)
    : result.replace(/{live_role}/g, "");

  return result;
}

// ─── Textos Padrão por Tipo de Conteúdo ─────────────────────────────────────

function getDefaultTexts(
  alert: AlertConfig,
  info: StreamInfo
): { titleLine: string; descLine: string } {
  const type = alert.contentType ?? "live";
  const safeTitle = truncateTitle(info.title);

  if (type === "upload") {
    return {
      titleLine: `**${info.streamer}** publicou um vídeo novo!`,
      descLine:  `📹 **${safeTitle}**`,
    };
  }

  if (type === "short") {
    return {
      titleLine: `**${info.streamer}** publicou um Short!`,
      descLine:  `🎬 **${safeTitle}**`,
    };
  }

  if (type === "vod") {
    return {
      titleLine: `**${info.streamer}** publicou a gravação de uma live!`,
      descLine:  `📹 **${safeTitle}**`,
    };
  }

  // Live (padrão)
  const viewersText = info.viewers && info.viewers !== "0"
    ? ` • 👥 ${info.viewers} espectadores`
    : "";

  return {
    titleLine: `**${info.streamer}** está ao vivo!`,
    descLine:  `🎮 **${info.game}**${viewersText}`,
  };
}

// ─── Builder do Payload ───────────────────────────────────────────────────────

/**
 * Constrói o payload final de Components v2 para envio ao Discord.
 */
export function buildDiscordPayload(alert: AlertConfig, info: StreamInfo): object {
  const roleId = alert.roleId;

  // Cor do container
  const accentColor = alert.embed?.color
    ? parseInt(alert.embed.color.replace("#", ""), 16)
    : alert.platform === "twitch" ? 0x9146FF : 0xFF0000;

  // Título e descrição (customizados ou padrão)
  const defaults = getDefaultTexts(alert, info);

  const titleLine = alert.embed?.title
    ? replaceVars(alert.embed.title, info, roleId)
    : defaults.titleLine;

  const descLine = alert.embed?.description
    ? replaceVars(alert.embed.description, info, roleId)
    : defaults.descLine;

  // Linha do link (editável na dashboard; antes era sempre "🔗 {url}")
  const linkLine = alert.embed?.showLink === false ? "" : replaceVars(alert.embed?.linkText ?? DEFAULT_LINK_TEXT, info, roleId).trim();

  // Texto completo do container
  const fullText = [`### ${titleLine}`, descLine, linkLine].filter(Boolean).join("\n");

  // Imagens: as da dashboard (com variáveis) ou, sem configuração, avatar e thumbnail da live
  const thumbUrl = httpUrl(replaceVars(alert.embed?.thumbnailUrl || "{avatar}", info, roleId));
  const imageUrl = httpUrl(replaceVars(alert.embed?.imageUrl || "{thumbnail}", info, roleId));

  // Componentes do container (seção só existe com miniatura; sem ela, texto simples)
  const containerComponents: any[] = [
    thumbUrl
      ? { type: 9, components: [{ type: 10, content: fullText }], accessory: { type: 11, media: { url: thumbUrl } } }
      : { type: 10, content: fullText },
  ];

  // Galeria de mídia (thumbnail da live/vídeo)
  if (imageUrl) {
    containerComponents.push({
      type: 12, // Media Gallery
      items: [{ media: { url: imageUrl } }],
    });
  }

  // Botão de link para a live/vídeo
  const button = alert.embed?.button;
  if (button?.enabled) {
    const target = httpUrl(replaceVars(button.target || "{url}", info, roleId));
    if (target) {
      const emoji = parseEmoji(button.emoji);
      containerComponents.push({
        type: 1, // Action Row
        components: [
          {
            type: 2, // Button
            style: 5, // Link
            label: (replaceVars(button.label || "Assistir", info, roleId) || "Assistir").slice(0, 80),
            url: target,
            ...(emoji ? { emoji } : {}),
          },
        ],
      });
    }
  }

  // Container principal
  const container: any = {
    type: 17, // Container
    accent_color: accentColor,
    components: containerComponents,
  };

  // Componentes do payload
  const payloadComponents: any[] = [];

  // Mensagem de texto (menção de cargo, etc.)
  const messageContent = alert.message ? replaceVars(alert.message, info, roleId) : "";
  if (messageContent) {
    payloadComponents.push({ type: 10, content: messageContent });
  }

  payloadComponents.push(container);

  return {
    flags: IS_COMPONENTS_V2,
    components: payloadComponents,
  };
}
