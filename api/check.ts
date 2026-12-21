/**
 * api/check.ts
 *
 * Vercel Cron Handler — executa a cada 2 minutos.
 * 
 * Fluxo:
 * 1. Conecta ao MongoDB
 * 2. Busca todos os GuildConfigs com liveAlerts configurados
 * 3. Deduplica alertas por handle+platform (1 check por canal único)
 * 4. Para cada canal único: verifica Twitch ou YouTube
 * 5. Se há conteúdo novo: para cada servidor que monitora esse canal → envia notificação Discord
 * 6. Salva o lastLiveId atualizado de volta ao banco
 */

import "dotenv/config";
import { connectDB } from "../lib/db.js";
import { GuildConfig, type ILiveAlert } from "../models/GuildConfig.js";
import { checkTwitchChannel, type TwitchStreamInfo } from "../lib/twitch.js";
import {
  checkYoutubeChannel,
  resolveYoutubeChannelId,
  type YoutubeVideoInfo,
} from "../lib/youtube.js";
import { buildDiscordPayload, type StreamInfo, type AlertConfig } from "../lib/notify.js";
import { sendNotification } from "../lib/discord.js";

// ─── Tipos ────────────────────────────────────────────────────────────────────

/** Chave de deduplicação: handle:platform */
type ChannelKey = string;

/** Trava em memória contra reenvio do mesmo conteúdo no mesmo processo */
const memoryNotifiedIds = new Map<ChannelKey, Set<string>>();

interface AlertWithGuild {
  guildId: string;
  configId: string;
  alertIndex: number;
  alert: ILiveAlert;
}
// ─── Normalização de handles ─────────────────────────────────────────────────

function normalizeChannelHandle(handle: string, platform: "twitch" | "youtube"): string {
  let normalized = handle.trim();

  if (platform === "twitch") {
    const match = normalized.match(/twitch\.tv\/([^/?#]+)/i);
    if (match) normalized = match[1];
    normalized = normalized.replace(/^@/, "");
    normalized = normalized.toLowerCase();
  } else {
    normalized = normalized.toLowerCase();
    normalized = normalized.replace(/\?.*$/, "");
    normalized = normalized.replace(/\/+$/, "");
  }

  return normalized;
}
// ─── Deduplicação ────────────────────────────────────────────────────────────

/**
 * Agrupa todos os alertas por handle+platform.
 * Isso garante que o mesmo canal seja checado uma única vez,
 * independentemente de quantos servidores o monitoram.
 */
function groupAlertsByChannel(
  configs: Array<{ guildId: string; _id: any; liveAlerts?: ILiveAlert[] }>
): Map<ChannelKey, AlertWithGuild[]> {
  const map = new Map<ChannelKey, AlertWithGuild[]>();

  for (const config of configs) {
    if (!config.liveAlerts?.length) continue;

    for (let i = 0; i < config.liveAlerts.length; i++) {
      const alert = config.liveAlerts[i];
      if (!alert.handle || !alert.channelId || !alert.platform) continue;

      const normalizedHandle = normalizeChannelHandle(alert.handle, alert.platform);
      const key: ChannelKey = `${normalizedHandle}:${alert.platform}`;
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push({
        guildId:    config.guildId,
        configId:   config._id.toString(),
        alertIndex: i,
        alert,
      });
    }
  }

  return map;
}

// ─── Conversores de Tipo ──────────────────────────────────────────────────────

function twitchToStreamInfo(info: TwitchStreamInfo): StreamInfo {
  return {
    streamer:  info.streamer,
    url:       info.url,
    title:     info.title,
    game:      info.game,
    viewers:   info.viewers,
    avatar:    info.avatar,
    thumbnail: info.thumbnail,
    banner:    info.banner,
  };
}

function youtubeToStreamInfo(info: YoutubeVideoInfo): StreamInfo {
  return {
    streamer:  info.channelName,
    url:       info.url,
    title:     info.title,
    game:      "YouTube",
    viewers:   info.viewers,
    avatar:    info.channelAvatar,
    thumbnail: info.thumbnail,
    banner:    info.channelBanner ?? "",
  };
}

// ─── Handler Principal ────────────────────────────────────────────────────────

interface CheckRequest {
  headers: Record<string, string | string[] | undefined>;
}

interface CheckResponse {
  status: (code: number) => {
    json: (data: any) => any;
  };
}

export default async function handler(req: CheckRequest, res: CheckResponse) {
  // Autenticação do cron (Vercel envia Authorization: Bearer <CRON_SECRET>)
  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret) {
    const authHeader = req.headers["authorization"];
    if (authHeader !== `Bearer ${cronSecret}`) {
      return res.status(401).json({ error: "Unauthorized" });
    }
  }

  const startTime = Date.now();
  console.log(`[Cron] ▶ Iniciando check de lives — ${new Date().toISOString()}`);

  try {
    await connectDB();

    // 1. Buscar todos os servidores com liveAlerts configurados
    const configs = await GuildConfig.find({
      liveAlerts: { $exists: true, $not: { $size: 0 } },
    }).lean();

    if (!configs.length) {
      console.log("[Cron] Nenhum servidor com liveAlerts. Encerrando.");
      return res.status(200).json({ checked: 0, elapsed: Date.now() - startTime });
    }

    console.log(`[Cron] ${configs.length} servidores com alertas. Deduplicando canais...`);

    // 2. Deduplica por handle+platform
    const channelMap = groupAlertsByChannel(configs as any[]);
    console.log(`[Cron] ${channelMap.size} canais únicos para verificar.`);

    // 3. Rastrear atualizações necessárias no banco
    // configId → { alertIndex → { id, publishedAt? } }
    const dbUpdates = new Map<
      string,
      Map<number, { id: string; publishedAt?: Date }>
    >();

    // Para YouTube, precisamos salvar o channelId resolvido também
    // configId → { alertIndex → youtubeChannelId }
    const ytChannelIdUpdates = new Map<string, Map<number, string>>();

    let notificationsSent = 0;

    // 4. Verificar cada canal único
    for (const [channelKey, alertsForChannel] of channelMap.entries()) {
      const [handle, platform] = channelKey.split(":") as [string, "twitch" | "youtube"];

      // Pegar o lastLiveId do primeiro alerta do grupo (todos compartilham o mesmo canal)
      // Usamos o do primeiro que tiver preenchido
      const lastLiveId = alertsForChannel.find(a => a.alert.lastLiveId)?.alert.lastLiveId ?? null;

      let newContentId: string | undefined;
      let newPublishedAt: Date | undefined;
      let streamInfo:   StreamInfo | null = null;
      let contentType:  "live" | "upload" | "short" | "vod" = "live";
      // Flag explícita para o caso Twitch offline — distingue de "mesma stream ainda ativa"
      let isOffline = false;

      try {
        if (platform === "twitch") {
          // ── Twitch ──────────────────────────────────────────────────────────
          const twitchInfo = await checkTwitchChannel(handle);

          if (twitchInfo) {
            // Nova live (stream ID diferente do registrado)
            if (twitchInfo.streamId !== lastLiveId) {
              newContentId = twitchInfo.streamId;
              streamInfo   = twitchToStreamInfo(twitchInfo);
              contentType  = "live";
              console.log(`[Cron] 🎮 Twitch ao vivo: ${handle} — "${twitchInfo.title}"`);
            } else {
              // Mesma stream ainda ativa — não notificar, não mexer no lastLiveId
              console.log(`[Cron] ⏸ Twitch: ${handle} ainda ao vivo (mesma stream). Sem notificação.`);
            }
          } else {
            // Offline — marcar para limpar o lastLiveId
            isOffline = true;
            console.log(`[Cron] 📴 Twitch: ${handle} ficou offline. Limpando lastLiveId.`);
          }
        } else if (platform === "youtube") {
          // ── YouTube ─────────────────────────────────────────────────────────
          // Precisamos do channelId — tentamos do primeiro alerta que tiver
          const firstWithChannelId = alertsForChannel.find(a => a.alert.youtubeChannelId);
          const cachedChannelId    = firstWithChannelId?.alert.youtubeChannelId;

          const channelId = await resolveYoutubeChannelId(handle, cachedChannelId);

          if (!channelId) {
            console.warn(`[Cron] ⚠️ YouTube: não foi possível resolver channelId para "${handle}". Pulando.`);
            continue;
          }

          // Salvar channelId em todos os alertas desse canal (se ainda não salvou)
          if (!cachedChannelId) {
            for (const entry of alertsForChannel) {
              if (!ytChannelIdUpdates.has(entry.configId)) {
                ytChannelIdUpdates.set(entry.configId, new Map());
              }
              ytChannelIdUpdates.get(entry.configId)!.set(entry.alertIndex, channelId);
            }
          }

          const knownVideoIds = new Set<string>(memoryNotifiedIds.get(channelKey) ?? []);
          let latestPublishedAt: Date | null = null;
          for (const entry of alertsForChannel) {
            if (entry.alert.lastLiveId) knownVideoIds.add(entry.alert.lastLiveId);
            for (const vid of entry.alert.notifiedVideoIds ?? []) {
              knownVideoIds.add(vid);
            }
            if (entry.alert.lastPublishedAt) {
              const d = new Date(entry.alert.lastPublishedAt);
              if (!Number.isNaN(d.getTime()) && (!latestPublishedAt || d > latestPublishedAt)) {
                latestPublishedAt = d;
              }
            }
          }

          const ytInfo = await checkYoutubeChannel(
            channelId,
            lastLiveId,
            knownVideoIds,
            latestPublishedAt
          );

          if (ytInfo) {
            newContentId = ytInfo.videoId;
            if (ytInfo.publishedAt) {
              const parsed = new Date(ytInfo.publishedAt);
              if (!Number.isNaN(parsed.getTime())) newPublishedAt = parsed;
            }
            streamInfo   = youtubeToStreamInfo(ytInfo);
            contentType  = ytInfo.type;
            console.log(`[Cron] 🎬 YouTube novo conteúdo: ${handle} — "${ytInfo.title}" (${ytInfo.type})`);
          } else {
            console.log(`[Cron] ✔ YouTube: ${handle} sem novidades.`);
          }
        }
      } catch (err) {
        console.error(`[Cron] Erro ao verificar ${handle} (${platform}):`, err);
        continue;
      }

      // 5. Se houver novo conteúdo, notificar todos os servidores
      if (streamInfo && newContentId) {
        for (const entry of alertsForChannel) {
          try {
            let shouldNotify = false;
            
            // Assume default behaviors for backwards compatibility (when fields are undefined)
            // Livestreams, Videos (uploads), and Shorts default to true. VODs default to false.
            const notifyLivestreams = entry.alert.notifyLivestreams ?? true;
            const notifyVideos      = entry.alert.notifyVideos ?? true;
            const notifyShorts      = entry.alert.notifyShorts ?? true;
            const notifyVods        = entry.alert.notifyVods ?? false;

            if (contentType === "live" && notifyLivestreams) shouldNotify = true;
            else if (contentType === "upload" && notifyVideos) shouldNotify = true;
            else if (contentType === "short" && notifyShorts) shouldNotify = true;
            else if (contentType === "vod" && notifyVods) shouldNotify = true;
            
            if (shouldNotify) {
              const alertConfig: AlertConfig = {
                platform,
                contentType,
                message:    entry.alert.message,
                useWebhook: entry.alert.useWebhook,
                webhookUrl: entry.alert.webhookUrl,
                channelId:  entry.alert.channelId,
                roleId:     entry.alert.roleId,
                embed:      entry.alert.embed,
              };

              const payload = buildDiscordPayload(alertConfig, streamInfo);

              await sendNotification({
                guildId: entry.guildId,
                alert: {
                  ...entry.alert,
                  contentType,
                },
                streamInfo,
                payload,
              });

              notificationsSent++;
            }
          } catch (sendErr) {
            console.error(`[Cron] Erro ao enviar notificação para guild ${entry.guildId}:`, sendErr);
          }

          // Registrar atualização do lastLiveId para este alerta
          if (!dbUpdates.has(entry.configId)) {
            dbUpdates.set(entry.configId, new Map());
          }
          dbUpdates.get(entry.configId)!.set(entry.alertIndex, {
            id: newContentId,
            publishedAt: newPublishedAt,
          });
        }

        // Registrar em memória imediatamente para impedir reenvio no mesmo processo
        if (platform === "youtube") {
          if (!memoryNotifiedIds.has(channelKey)) {
            memoryNotifiedIds.set(channelKey, new Set());
          }
          memoryNotifiedIds.get(channelKey)!.add(newContentId);
        }
      } else if (isOffline && lastLiveId) {
        // Canal ficou offline — limpar lastLiveId em todos os alertas
        for (const entry of alertsForChannel) {
          if (entry.alert.lastLiveId) {
            if (!dbUpdates.has(entry.configId)) {
              dbUpdates.set(entry.configId, new Map());
            }
            dbUpdates.get(entry.configId)!.set(entry.alertIndex, { id: "" }); // string vazia = limpar
          }
        }
      }
    }

    // 6. Persistir atualizações no banco (em batch)
    if (dbUpdates.size > 0 || ytChannelIdUpdates.size > 0) {
      console.log(`[Cron] Salvando atualizações em ${dbUpdates.size + ytChannelIdUpdates.size} configurações...`);

      const allConfigIds = new Set([...dbUpdates.keys(), ...ytChannelIdUpdates.keys()]);

      for (const configId of allConfigIds) {
        try {
          const liveIdMap = dbUpdates.get(configId);
          const ytMap     = ytChannelIdUpdates.get(configId);

          // Atualizar lastLiveId (e histórico do YouTube)
          if (liveIdMap) {
            for (const [idx, update] of liveIdMap.entries()) {
              if (!update.id) {
                await GuildConfig.updateOne(
                  { _id: configId },
                  { $unset: { [`liveAlerts.${idx}.lastLiveId`]: "" } }
                );
              } else {
                const setFields: Record<string, any> = {
                  [`liveAlerts.${idx}.lastLiveId`]: update.id,
                };
                if (update.publishedAt) {
                  setFields[`liveAlerts.${idx}.lastPublishedAt`] = update.publishedAt;
                }
                await GuildConfig.updateOne(
                  { _id: configId },
                  {
                    $set: setFields,
                    $push: {
                      [`liveAlerts.${idx}.notifiedVideoIds`]: {
                        $each: [update.id],
                        $slice: -20,
                      },
                    },
                  }
                );
              }
            }
          }

          // Atualizar youtubeChannelId (cache) usando arrayFilters
          if (ytMap) {
            for (const [idx, channelId] of ytMap.entries()) {
              await GuildConfig.updateOne(
                { _id: configId },
                {
                  $set: {
                    [`liveAlerts.${idx}.youtubeChannelId`]:          channelId,
                    [`liveAlerts.${idx}.youtubeChannelIdCachedAt`]:  new Date(),
                  },
                }
              );
            }
          }
        } catch (dbErr) {
          console.error(`[Cron] Erro ao salvar config ${configId}:`, dbErr);
        }
      }
    }

    const elapsed = Date.now() - startTime;
    console.log(
      `[Cron] ✅ Concluído — ${channelMap.size} canais verificados, ${notificationsSent} notificações enviadas (${elapsed}ms)`
    );

    return res.status(200).json({
      ok: true,
      channels: channelMap.size,
      notifications: notificationsSent,
      elapsed,
    });
  } catch (err: any) {
    console.error("[Cron] ❌ Erro fatal:", err);
    return res.status(500).json({ error: err.message });
  }
}
