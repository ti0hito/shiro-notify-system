import "dotenv/config";
import handler from "./api/check.js";

console.log("🟢 Iniciando ambiente de desenvolvimento (Shiro Live Notify local)...");
console.log("⏱ O check será executado agora e depois a cada 2 minutos.\n");

async function run() {
  // Mock dos objetos Request e Response da Vercel
  const req = { 
    headers: {
      authorization: process.env.CRON_SECRET ? `Bearer ${process.env.CRON_SECRET}` : undefined
    } 
  } as any;
  const res = {
    status: (code: number) => ({
      json: (data: any) => {
        console.log(`\n[Local Server] Resposta final (${code}):`, data);
        console.log("--------------------------------------------------\n");
      },
      send: (data: any) => {
        console.log(`\n[Local Server] Resposta final (${code}):`, data);
        console.log("--------------------------------------------------\n");
      }
    })
  } as any;

  try {
    await handler(req, res);
  } catch (error) {
    console.error("[Local Server] Erro ao executar handler:", error);
  }
}

// Roda imediatamente a primeira vez
run();

// Configura o loop para rodar a cada 2 minutos (120000 ms)
setInterval(run, 2 * 60 * 1000);
