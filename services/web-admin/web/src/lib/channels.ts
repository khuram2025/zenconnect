import { Camera, Mail, MessageCircle, MessageSquare, MessagesSquare, Phone, Send, Smartphone } from "lucide-react";

/** Digital channels the channels service handles (services/channels model.Channels). */
export const DIGITAL = ["chat", "whatsapp", "messenger", "instagram", "telegram", "sms", "email"] as const;
export type DigitalChannel = (typeof DIGITAL)[number];
/** Every channel a queue or agent can take (services/acd engine.Channels). */
export const ALL_CHANNELS = ["voice", ...DIGITAL] as const;
export type AnyChannel = (typeof ALL_CHANNELS)[number];

export const CHANNEL_LABEL: Record<AnyChannel, string> = {
  voice: "Voice", chat: "Web chat", whatsapp: "WhatsApp", messenger: "Messenger", instagram: "Instagram",
  telegram: "Telegram", sms: "SMS", email: "Email",
};
export const CHANNEL_ICON: Record<AnyChannel, typeof Mail> = {
  voice: Phone, chat: MessageSquare, whatsapp: MessageCircle, messenger: MessagesSquare, instagram: Camera,
  telegram: Send, sms: Smartphone, email: Mail,
};
/** Agent capacity when none is configured (mirrors engine.DefaultCapacity). */
export const DEFAULT_CAPACITY: Record<AnyChannel, number> = {
  voice: 1, chat: 3, whatsapp: 3, messenger: 3, instagram: 3, telegram: 3, sms: 3, email: 2,
};
export const channelLabel = (c: string) => CHANNEL_LABEL[c as AnyChannel] ?? c;
