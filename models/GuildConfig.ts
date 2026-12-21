import mongoose, { Schema, Document } from "mongoose";

// ─── Tipos do Subdocumento de Live Alert ─────────────────────────────────────

export interface ILiveAlert {
  id: string;
  platform: "twitch" | "youtube";
  handle: string;
  channelId: string;          // Canal Discord onde notificar
  message: string;            // Mensagem de texto (suporta {streamer}, {url}, etc.)
  useWebhook?: boolean;
  webhookUrl?: string;
  embed?: {
    title?: string;
    description?: string;
    color?: string;
    imageUrl?: string;
    thumbnailUrl?: string;
    showLink?: boolean;
    linkText?: string;
    button?: { enabled?: boolean; label?: string; emoji?: string; target?: string };
  };
  roleId?: string;
  lastLiveId?: string;        // ID da última live/vídeo notificado (evita reenvio)
  notifiedVideoIds?: string[]; // Histórico dos últimos vídeos notificados (evita loop de cache RSS)
  lastPublishedAt?: Date;     // Data de publicação do último conteúdo notificado
  notifyVods?: boolean;
  notifyVideos?: boolean;
  notifyShorts?: boolean;
  notifyLivestreams?: boolean;
  // Cache do channelId do YouTube (evita gastar quota toda vez)
  youtubeChannelId?: string;
  youtubeChannelIdCachedAt?: Date;
}

export interface ILiveAlertResets {
  count: number;
  lastResetAt: Date;
}

// ─── Interface mínima do GuildConfig (apenas o que importa para este serviço) ─

export interface IGuildConfig extends Document {
  guildId: string;
  liveAlerts?: ILiveAlert[];
  liveAlertResets?: ILiveAlertResets;
}

// ─── Schema ──────────────────────────────────────────────────────────────────

const GuildConfigSchema = new Schema<IGuildConfig>(
  {
    guildId: { type: String, required: true, unique: true, index: true },
    liveAlerts: {
      type: [
        {
          id: String,
          platform: { type: String, enum: ["twitch", "youtube"], required: true },
          handle: { type: String, required: true },
          channelId: { type: String, required: true },
          message: { type: String },
          useWebhook: { type: Boolean },
          webhookUrl: { type: String },
          embed: {
            title: { type: String },
            description: { type: String },
            color: { type: String },
            imageUrl: { type: String },
            thumbnailUrl: { type: String },
            showLink: { type: Boolean },
            linkText: { type: String },
            button: {
              enabled: { type: Boolean },
              label: { type: String },
              emoji: { type: String },
              target: { type: String },
            },
          },
          roleId: { type: String },
          lastLiveId: { type: String },
          notifiedVideoIds: { type: [String] },
          lastPublishedAt: { type: Date },
          notifyVods: { type: Boolean },
          notifyVideos: { type: Boolean },
          notifyShorts: { type: Boolean },
          notifyLivestreams: { type: Boolean },
          youtubeChannelId: { type: String },
          youtubeChannelIdCachedAt: { type: Date },
        },
      ],
    },
    liveAlertResets: {
      count: { type: Number, default: 0 },
      lastResetAt: { type: Date, default: Date.now },
    },
  },
  {
    // Não usar timestamps para não sobrescrever updatedAt do bot
    timestamps: false,
    // strict: false permite que outros campos do GuildConfig existam sem erro
    strict: false,
    versionKey: false,
  }
);

// Exporta o modelo — usa a mesma collection "guildconfigs" do bot
export const GuildConfig =
  (mongoose.models["GuildConfig"] as mongoose.Model<IGuildConfig>) ||
  mongoose.model<IGuildConfig>("GuildConfig", GuildConfigSchema, "guildconfigs");
