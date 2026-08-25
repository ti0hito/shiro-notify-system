/**
 * Script de emergência: limpa o lastLiveId do alerta YouTube da guild 1317282960747008000
 * para forçar o sistema a redetectar e notificar a live atual.
 *
 * Como rodar: npx tsx fix-lastliveid.ts
 */
import "dotenv/config";
import { connectDB } from "./lib/db.js";
import { GuildConfig } from "./models/GuildConfig.js";

const TARGET_GUILD = "1317282960747008000";

async function main() {
  console.log("🔧 Conectando ao banco...");
  await connectDB();

  const config = await GuildConfig.findOne({ guildId: TARGET_GUILD }).lean() as any;
  if (!config) {
    console.error("❌ Guild não encontrada!");
    process.exit(1);
  }

  console.log(`\n📋 Alertas da guild ${TARGET_GUILD}:`);
  for (let i = 0; i < (config.liveAlerts ?? []).length; i++) {
    const alert = config.liveAlerts[i];
    console.log(`  [${i}] platform: ${alert.platform}, handle: ${alert.handle}, lastLiveId: ${alert.lastLiveId ?? "VAZIO"}`);
  }

  // Limpar lastLiveId de todos os alertas YouTube dessa guild
  const ytIndexes: number[] = [];
  for (let i = 0; i < (config.liveAlerts ?? []).length; i++) {
    if (config.liveAlerts[i].platform === "youtube") {
      ytIndexes.push(i);
    }
  }

  if (ytIndexes.length === 0) {
    console.log("\n⚠️  Nenhum alerta YouTube encontrado!");
    process.exit(0);
  }

  console.log(`\n🗑️  Limpando lastLiveId dos alertas YouTube (indexes: ${ytIndexes.join(", ")})...`);

  for (const idx of ytIndexes) {
    await GuildConfig.updateOne(
      { guildId: TARGET_GUILD },
      { $unset: { [`liveAlerts.${idx}.lastLiveId`]: "" } }
    );
    console.log(`  ✅ Limpo alerta [${idx}]`);
  }

  // Verificar resultado
  const updated = await GuildConfig.findOne({ guildId: TARGET_GUILD }).lean() as any;
  console.log("\n📋 Estado após limpeza:");
  for (let i = 0; i < (updated.liveAlerts ?? []).length; i++) {
    const alert = updated.liveAlerts[i];
    if (alert.platform === "youtube") {
      console.log(`  [${i}] handle: ${alert.handle}, lastLiveId: ${alert.lastLiveId ?? "✅ LIMPO"}`);
    }
  }

  console.log("\n✅ Pronto! No próximo cron (ou ao chamar /api/check) o sistema vai redetectar a live e notificar.");
  process.exit(0);
}

main().catch(e => { console.error(e); process.exit(1); });
