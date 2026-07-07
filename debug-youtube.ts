/**
 * Script de diagnóstico para checar o que o RSS Feed está retornando
 * e o que está salvo no banco de dados para o canal do YouTube.
 * 
 * Como rodar: npx tsx debug-youtube.ts
 */
import "dotenv/config";
import { connectDB } from "./lib/db.js";
import { GuildConfig } from "./models/GuildConfig.js";

async function main() {
  console.log("🔍 Conectando ao banco de dados...\n");
  await connectDB();

  // Buscar todos os alertas do YouTube
  const configs = await GuildConfig.find({
    liveAlerts: { $exists: true, $not: { $size: 0 } }
  }).lean();

  for (const config of configs as any[]) {
    for (const alert of config.liveAlerts ?? []) {
      if (alert.platform !== "youtube") continue;

      console.log("=".repeat(60));
      console.log(`🏠 Guild: ${config.guildId}`);
      console.log(`📺 Handle: ${alert.handle}`);
      console.log(`📌 YoutubeChannelId salvo: ${alert.youtubeChannelId ?? "❌ NÃO SALVO"}`);
      console.log(`🔖 lastLiveId salvo: ${alert.lastLiveId ?? "❌ VAZIO (nunca notificou)"}`);

      const channelId = alert.youtubeChannelId;
      if (!channelId) {
        console.log("⚠️  Sem channelId no banco. Não é possível checar RSS sem resolver o handle primeiro.\n");
        continue;
      }

      // Buscar o RSS Feed diretamente
      console.log(`\n📡 Buscando RSS Feed para channelId: ${channelId}...`);
      try {
        const rssUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`;
        const res = await fetch(rssUrl, {
          headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" }
        });

        if (!res.ok) {
          console.log(`❌ Erro ao buscar RSS: ${res.status}`);
          continue;
        }

        const xml = await res.text();
        const entryRegex = /<entry>([\s\S]*?)<\/entry>/g;
        const videoIdRegex = /<yt:videoId>([^<]+)<\/yt:videoId>/;
        const titleRegex = /<title>([^<]+)<\/title>/;
        const publishedRegex = /<published>([^<]+)<\/published>/;

        const entries: any[] = [];
        let match: RegExpExecArray | null;
        while ((match = entryRegex.exec(xml)) !== null) {
          const entryXml = match[1];
          const vid = videoIdRegex.exec(entryXml)?.[1]?.trim();
          const title = titleRegex.exec(entryXml)?.[1]?.trim();
          const published = publishedRegex.exec(entryXml)?.[1]?.trim();
          if (vid && title) entries.push({ vid, title, published });
        }

        if (!entries.length) {
          console.log("⚠️  RSS Feed não retornou nenhuma entrada. Canal privado ou sem vídeos?");
          continue;
        }

        console.log(`\n✅ ${entries.length} entradas encontradas no RSS Feed:`);
        for (let i = 0; i < Math.min(entries.length, 5); i++) {
          const e = entries[i];
          const isLastNotified = e.vid === alert.lastLiveId;
          const isNew = i === 0 && e.vid !== alert.lastLiveId;
          console.log(`  ${i + 1}. [${e.vid}] "${e.title}" (${e.published})`);
          if (isLastNotified) console.log(`       ☝️  <- Este é o lastLiveId salvo no banco`);
          if (isNew) console.log(`       🆕 <- Este DEVERIA ter sido notificado!`);
        }

        const latestId = entries[0]?.vid;
        if (latestId === alert.lastLiveId) {
          console.log(`\n✅ Tudo certo! O último vídeo (${latestId}) já foi notificado.`);
        } else if (!alert.lastLiveId) {
          console.log(`\n⚠️  lastLiveId está VAZIO. O sistema deveria notificar: "${entries[0]?.title}" (${latestId})`);
          console.log(`   Isso significa que a notificação falhou ao salvar de volta ao banco ou a 1ª vez não notificou.`);
        } else {
          console.log(`\n🚨 VÍDEO NOVO DETECTADO MAS NÃO NOTIFICADO!`);
          console.log(`   Banco tem: ${alert.lastLiveId}`);
          console.log(`   RSS tem:   ${latestId} — "${entries[0]?.title}"`);
        }
      } catch (err) {
        console.error("Erro ao buscar RSS:", err);
      }

      console.log();
    }
  }

  process.exit(0);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
