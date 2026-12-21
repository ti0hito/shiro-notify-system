/**
 * worker.ts
 *
 * Entrypoint contínuo para rodar o shiro-live-notify em VPS (Ubuntu / PM2 / systemd).
 * Preserva caches em memória (token Twitch, channelId/avatar YouTube) e conexão MongoDB.
 *
 * Variáveis opcionais:
 *   CHECK_INTERVAL_MS — Intervalo entre checks em ms (padrão: 60000 = 1 min)
 *   RUN_ONCE=true     — Executa apenas um ciclo e encerra (ou passe --once na CLI)
 */
import "dotenv/config";
import mongoose from "mongoose";
import handler from "./api/check.js";

const DEFAULT_INTERVAL_MS = 60 * 1000;
const parsedInterval = Number(process.env.CHECK_INTERVAL_MS);
const INTERVAL_MS =
  Number.isFinite(parsedInterval) && parsedInterval >= 10_000
    ? parsedInterval
    : DEFAULT_INTERVAL_MS;

const runOnce =
  process.argv.includes("--once") || process.env.RUN_ONCE === "true";

let isRunning = false;
let isShuttingDown = false;
let timer: ReturnType<typeof setInterval> | null = null;

async function runCheck(): Promise<void> {
  if (isShuttingDown) return;
  if (isRunning) {
    console.warn("[Worker] ⏳ Check anterior ainda em execução; pulando este ciclo.");
    return;
  }

  isRunning = true;
  try {
    const req = {
      headers: {
        authorization: process.env.CRON_SECRET
          ? `Bearer ${process.env.CRON_SECRET}`
          : undefined,
      },
    } as any;

    const res = {
      status(code: number) {
        return {
          json(data: unknown) {
            if (code >= 400) {
              console.error(`[Worker] ❌ Resposta ${code}:`, data);
            }
          },
          send(data: unknown) {
            if (code >= 400) {
              console.error(`[Worker] ❌ Resposta ${code}:`, data);
            }
          },
        };
      },
    } as any;

    await handler(req, res);
  } catch (err) {
    console.error("[Worker] ❌ Erro inesperado ao executar check:", err);
  } finally {
    isRunning = false;
  }
}

async function shutdown(signal: string): Promise<void> {
  if (isShuttingDown) return;
  isShuttingDown = true;

  console.log(`\n[Worker] Recebido ${signal}. Encerrando...`);
  if (timer) {
    clearInterval(timer);
    timer = null;
  }

  // Aguarda o ciclo atual terminar antes de fechar o banco (máx. 30s)
  const waitStart = Date.now();
  while (isRunning && Date.now() - waitStart < 30_000) {
    await new Promise((r) => setTimeout(r, 250));
  }

  try {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
      console.log("[Worker] Conexão MongoDB encerrada.");
    }
  } catch (err) {
    console.error("[Worker] Erro ao desconectar MongoDB:", err);
  }

  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

async function main(): Promise<void> {
  if (runOnce) {
    console.log("[Worker] Executando ciclo único (--once)...");
    await runCheck();
    await shutdown("once");
    return;
  }

  console.log(
    `[Worker] 🟢 Iniciado — intervalo de ${Math.round(INTERVAL_MS / 1000)}s.`
  );

  await runCheck();
  if (!isShuttingDown) {
    timer = setInterval(() => {
      void runCheck();
    }, INTERVAL_MS);
  }
}

void main();
