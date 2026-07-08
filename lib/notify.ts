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
  };
}

// ─── Substituição de Variáveis ────────────────────────────────────────────────

function replaceVars(text: string, info: StreamInfo, roleId?: string): string {
  if (!text) return "";

  let result = text
    .replace(/{streamer}/g,  info.streamer)
    .replace(/{url}/g,       info.url)
    .replace(/{title}/g,     info.title)
    .replace(/{game}/g,      info.game)
    .replace(/{viewers}/g,   info.viewers)
    .replace(/{avatar}/g,    info.avatar)
    .replace(/{thumbnail}/g, info.thumbnail);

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

  if (type === "upload") {
    return {
      titleLine: `**${info.streamer}** publicou um vídeo novo!`,
      descLine:  `📹 **${info.title}**`,
    };
  }

  if (type === "short") {
    return {
      titleLine: `**${info.streamer}** publicou um Short!`,
      descLine:  `🎬 **${info.title}**`,
    };
  }

  if (type === "vod") {
    return {
      titleLine: `**${info.streamer}** publicou a gravação de uma live!`,
      descLine:  `📹 **${info.title}**`,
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

  // Texto completo do container
  const fullText = `### ${titleLine}\n${descLine}\n🔗 ${info.url}`;

  // Seção com thumbnail opcional
  const sectionData: any = { content: fullText };
  if (info.avatar) sectionData.thumbnail = { media: { url: info.avatar }, type: 11 };

  // Componentes do container
  const containerComponents: any[] = [
    {
      type: 9,       // Section
      components: [
        { type: 10, content: fullText }, // Text Display
      ],
      ...(info.avatar ? { accessory: { type: 11, media: { url: info.avatar } } } : {}),
    },
  ];

  // Galeria de mídia (thumbnail da live/vídeo)
  if (info.thumbnail) {
    containerComponents.push({
      type: 12, // Media Gallery
      items: [{ media: { url: info.thumbnail } }],
    });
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
