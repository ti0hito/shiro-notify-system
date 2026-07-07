/**
 * fix-channel-id.ts
 * Descobre o channelId correto a partir de um videoId conhecido
 * e atualiza o banco de dados automaticamente.
 * 
 * Como rodar: npx tsx fix-channel-id.ts
 */
import "dotenv/config";
import { connectDB } from "./lib/db.js";
import { GuildConfig } from "./models/GuildConfig.js";

const KNOWN_VIDEO_ID = "xzeLAY6k3PY"; // vídeo da live que funcionou
const API_KEYS = (process.env.YOUTUBE_API_KEYS || process.env.YOUTUBE_API_KEY || "")
  .split(",").map(k => k.trim()).filter(Boolean);

async function findRealChannelId(): Promise<string | null> {
  // 1. Tentar via API (videos endpoint — 1 unit)
  for (const key of API_KEYS) {
    try {
      const res = await fetch(
        `https://www.googleapis.com/youtube/v3/videos?part=snippet&id=${KNOWN_VIDEO_ID}&key=${key}`
      );
      if (res.ok) {
        const data = await res.json() as any;
        const channelId = data.items?.[0]?.snippet?.channelId;
        if (channelId) {
          console.log(`✅ ChannelId encontrado via API: ${channelId}`);
          return channelId;
        }
      }
    } catch {}
  }

  // 2. Tentar via RSS do vídeo (sem chave, grátis)
  try {
    const res = await fetch(
      `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${KNOWN_VIDEO_ID}&format=json`
    );
    if (res.ok) {
      const data = await res.json() as any;
      // oembed não retorna channelId direto, mas devolve author_url tipo:
      // "https://www.youtube.com/channel/UCxxxxxxxx"
      const authorUrl: string = data.author_url ?? "";
      const match = authorUrl.match(/channel\/(UC[^/?]+)/);
      if (match) {
        console.log(`✅ ChannelId encontrado via oEmbed: ${match[1]}`);
        return match[1];
      }
    }
  } catch {}

  return null;
}

async function testRss(channelId: string): Promise<boolean> {
  try {
    const res = await fetch(
      `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`,
      { headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" } }
    );
    if (res.ok) {
      const xml = await res.text();
      const count = (xml.match(/<yt:videoId>/g) || []).length;
      console.log(`✅ RSS funcionando! ${count} vídeos encontrados.`);
      return true;
    }
    console.log(`❌ RSS retornou ${res.status}`);
    return false;
  } catch (err) {
    console.log(`❌ Erro ao testar RSS:`, err);
    return false;
  }
}

async function main() {
  console.log("🔍 Iniciando correção do channelId...\n");

  const realChannelId = await findRealChannelId();
  if (!realChannelId) {
    console.error("❌ Não foi possível descobrir o channelId por nenhum método.");
    console.error("   Verifique se YOUTUBE_API_KEYS está no .env e se a cota não está zerada.");
    process.exit(1);
  }

  console.log(`\n📡 Testando RSS com o channelId correto: ${realChannelId}`);
  const rssOk = await testRss(realChannelId);
  if (!rssOk) {
    console.error("❌ O channelId correto também não funciona no RSS. Problema externo do YouTube.");
    process.exit(1);
  }

  console.log("\n💾 Conectando ao banco de dados...");
  await connectDB();

  const configs = await GuildConfig.find({
    liveAlerts: { $exists: true, $not: { $size: 0 } }
  });

  let updated = 0;
  for (const config of configs as any[]) {
    let changed = false;
    for (const alert of config.liveAlerts ?? []) {
      if (alert.platform !== "youtube") continue;

      const oldId = alert.youtubeChannelId;
      if (oldId !== realChannelId) {
        console.log(`  📝 Guild ${config.guildId}: ${oldId ?? "vazio"} → ${realChannelId}`);
        alert.youtubeChannelId = realChannelId;
        alert.youtubeChannelIdCachedAt = new Date();
        changed = true;
      }
    }
    if (changed) {
      await GuildConfig.updateOne(
        { _id: config._id },
        { $set: { liveAlerts: config.liveAlerts } }
      );
      updated++;
    }
  }

  if (updated > 0) {
    console.log(`\n✅ ${updated} config(s) atualizada(s) com o channelId correto!`);
    console.log("   Reinicie o serviço ou aguarde o próximo ciclo para ver as notificações.");
  } else {
    console.log("\nℹ️  Nenhuma alteração necessária — o channelId já estava correto.");
  }

  process.exit(0);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
