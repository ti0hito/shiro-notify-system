import dns from 'dns';

dns.setServers(['1.1.1.1', '1.0.0.1']);
dns.setDefaultResultOrder('ipv4first');

import mongoose from "mongoose";

let isConnected = false;

/**
 * Singleton de conexão com o MongoDB.
 * Reutiliza a conexão entre invocações do Vercel (warm starts).
 */
export async function connectDB(): Promise<void> {
  if (isConnected) return;

  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error("[DB] MONGO_URI não configurada!");

  await mongoose.connect(uri, {
    serverSelectionTimeoutMS: 5000,
    socketTimeoutMS: 10000,
  });

  isConnected = true;
  console.log("[DB] Conectado ao MongoDB.");
}
