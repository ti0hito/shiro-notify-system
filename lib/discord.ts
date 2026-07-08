/**
 * lib/discord.ts
 *
 * Envia notificações diretamente ao Discord, sem depender de um endpoint HTTP do bot.
 *
 * Estratégia de envio (em ordem de prioridade):
 * 1. Webhook configurado pelo usuário (alert.useWebhook && alert.webhookUrl)
 * 2. Discord Bot API (usando DISCORD_BOT_TOKEN + channelId)
 * 3. Fallback: POST /webhooks/live-alert no bot Shiro (BOT_WEBHOOK_URL)
 */

const DISCORD_BOT_TOKEN = process.env.DISCORD_BOT_TOKEN!;
const BOT_WEBHOOK_URL   = process.env.BOT_WEBHOOK_URL ?? "";

const DISCORD_API = "https://discord.com/api/v10";

// ─── Envio via Webhook do Usuário ─────────────────────────────────────────────

async function sendViaWebhook(webhookUrl: string, payload: object): Promise<boolean> {
  try {
    const sep       = webhookUrl.includes("?") ? "&" : "?";
    const targetUrl = `${webhookUrl}${sep}with_components=true`;

    const res = await fetch(targetUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      console.error(`[Discord] Erro ${res.status} ao enviar via webhook: ${body}`);
      return false;
    }

    return true;
  } catch (err) {
    console.error("[Discord] Falha ao enviar via webhook:", err);
    return false;
  }
}

// ─── Envio via Discord Bot API ────────────────────────────────────────────────

async function sendViaBotApi(channelId: string, payload: object): Promise<boolean> {
  if (!DISCORD_BOT_TOKEN) return false;

  try {
    const res = await fetch(`${DISCORD_API}/channels/${channelId}/messages`, {
      method: "POST",
      headers: {
        "Content-Type":  "application/json",
        "Authorization": `Bot ${DISCORD_BOT_TOKEN}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      console.error(`[Discord] Erro ${res.status} ao enviar via Bot API no canal ${channelId}: ${body}`);
      return false;
    }

    return true;
  } catch (err) {
    console.error(`[Discord] Falha ao enviar via Bot API no canal ${channelId}:`, err);
    return false;
  }
}

// ─── Fallback: POST no bot Shiro ──────────────────────────────────────────────

async function sendViaBotWebhook(
  guildId: string,
  alert: any,
  streamInfo: any
): Promise<boolean> {
  if (!BOT_WEBHOOK_URL) return false;

  try {
    const res = await fetch(`${BOT_WEBHOOK_URL}/webhooks/live-alert`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        // Opcional: adicionar autenticação futuramente
      },
      body: JSON.stringify({ type: "live_alert", guildId, alert, streamInfo }),
      signal: AbortSignal.timeout(10000),
    });

    return res.ok;
  } catch (err) {
    console.error("[Discord] Falha ao enviar via bot webhook:", err);
    return false;
  }
}

// ─── Função Principal ────────────────────────────────────────────────────────

export interface SendNotificationOptions {
  guildId: string;
  alert: {
    channelId?: string;
    useWebhook?: boolean;
    webhookUrl?: string;
    handle: string;
    platform: string;
    roleId?: string;
    message?: string;
    embed?: any;
    contentType?: "live" | "upload" | "short" | "vod";
  };
  streamInfo: {
    streamer: string;
    url: string;
    title: string;
    game: string;
    viewers: string;
    avatar: string;
    thumbnail: string;
  };
  payload: object; // Payload Components v2 já construído
}

/**
 * Envia uma notificação de live/vídeo para o Discord.
 * Tenta métodos em ordem de prioridade.
 */
export async function sendNotification(opts: SendNotificationOptions): Promise<void> {
  const { guildId, alert, streamInfo, payload } = opts;

  // 1. Webhook do usuário (prioridade máxima)
  if (alert.useWebhook && alert.webhookUrl) {
    const ok = await sendViaWebhook(alert.webhookUrl, payload);
    if (ok) {
      console.log(`[Discord] ✅ Notificação enviada via webhook para ${alert.handle} (guild ${guildId})`);
      return;
    }
    console.warn(`[Discord] Webhook falhou, tentando Bot API...`);
  }

  // 2. Discord Bot API (via token do bot)
  if (alert.channelId && DISCORD_BOT_TOKEN) {
    const ok = await sendViaBotApi(alert.channelId, payload);
    if (ok) {
      console.log(`[Discord] ✅ Notificação enviada via Bot API para ${alert.handle} (canal ${alert.channelId}, guild ${guildId})`);
      return;
    }
    console.warn(`[Discord] Bot API falhou, tentando bot webhook...`);
  }

  // 3. Fallback: POST no endpoint do bot Shiro
  if (BOT_WEBHOOK_URL) {
    const ok = await sendViaBotWebhook(guildId, alert, streamInfo);
    if (ok) {
      console.log(`[Discord] ✅ Notificação enviada via bot webhook para ${alert.handle} (guild ${guildId})`);
      return;
    }
  }

  console.error(`[Discord] ❌ Todos os métodos de envio falharam para ${alert.handle} (guild ${guildId})`);
}
