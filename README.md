# shiro-live-notify

Microserviço dedicado de detecção de lives, uploads e shorts para o bot **Shiro**. Roda como um **Vercel Cron Job** a cada 2 minutos, completamente independente do bot.

## Por que esse serviço existe?

O sistema antigo chamava a YouTube Data API v3 (`search`, 100 units cada) uma vez por servidor que monitorava um canal. Com dezenas de servidores, a cota diária de 10.000 units era excedida em minutos.

Este serviço resolve o problema com duas mudanças fundamentais:

1. **Deduplicação por canal**: se 100 servidores monitoram o mesmo `@streamer`, o check é feito **uma única vez** e o resultado é distribuído para todos.
2. **RSS Feed gratuito do YouTube**: em vez da API `search` (100 units), usa o feed RSS do canal (`youtube.com/feeds/videos.xml`) que é **completamente gratuito e sem quota**.

## Custo de Quota

| Operação | Antes | Depois |
|---|---|---|
| Detectar novo vídeo/live YouTube | 100–200 units/canal/check | **0 units** (RSS) |
| Confirmar se uma live está ao vivo | 100 units | **1 unit** (`videos` API) |
| Resolver handle → channelId | 100 units | **1 unit** (apenas na 1ª vez, salvo no banco) |
| Twitch | Sem problema de quota | Sem problema de quota |

## Estrutura

```
shiro-live-notify/
├── api/
│   └── check.ts          # Handler do Vercel Cron (ponto de entrada)
├── lib/
│   ├── youtube.ts        # Detector YouTube via RSS Feed
│   ├── twitch.ts         # Detector Twitch via Helix API
│   ├── discord.ts        # Envio de notificações ao Discord
│   ├── notify.ts         # Builder de payload Components v2
│   └── db.ts             # Conexão MongoDB singleton
├── models/
│   └── GuildConfig.ts    # Schema mínimo (só campos de liveAlerts)
├── vercel.json           # Cron: cada 2 minutos
└── .env.example          # Template de variáveis de ambiente
```

## Configuração

### 1. Variáveis de Ambiente

Copie `.env.example` para `.env` e preencha:

```env
MONGO_URI=               # Mesmo do bot Shiro
TWITCH_CLIENT_ID=        # Mesmo do bot
TWITCH_CLIENT_SECRET=    # Mesmo do bot
YOUTUBE_API_KEY=         # Mesmo do bot (usado RARAMENTE — só para resolver handle→channelId na 1ª vez)
DISCORD_BOT_TOKEN=       # Token do bot (para enviar mensagens via API)
CRON_SECRET=             # Segredo aleatório (configurar também na Vercel)
```

### 2. Deploy na Vercel

```bash
npm install -g vercel
vercel --prod
```

Na dashboard da Vercel → Settings → Environment Variables → adicionar todas as variáveis acima.

Na dashboard da Vercel → Settings → Cron Jobs → você verá o cron configurado (`*/2 * * * *`).

### 3. Configurar CRON_SECRET na Vercel

A Vercel envia o header `Authorization: Bearer <CRON_SECRET>` nas chamadas do cron. Configure o mesmo valor nas Environment Variables da Vercel.

## Como funciona o envio de notificações

O serviço envia diretamente ao Discord (sem depender de uma URL do bot) usando 3 métodos em ordem de prioridade:

1. **Webhook do usuário** (se configurado no alerta) — sem precisar do bot token
2. **Discord Bot API** com `DISCORD_BOT_TOKEN` — envia ao canal Discord
3. **Fallback**: POST no endpoint `/webhooks/live-alert` do bot (requer `BOT_WEBHOOK_URL`)

## Testar localmente

```bash
# Copiar env
cp .env.example .env
# Editar .env com suas credenciais

# Rodar o handler manualmente (simula uma chamada do cron)
npx tsx api/check.ts
```

Ou com a Vercel CLI:
```bash
vercel dev
# Em outro terminal:
curl -H "Authorization: Bearer <CRON_SECRET>" http://localhost:3000/api/check
```
