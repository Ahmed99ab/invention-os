// Owner notifications for significant verified results. Only ever messages the owner's own chat.
export interface Notifier { notify(text: string): Promise<void> }

export const silent: Notifier = { async notify() {} };

/** Telegram Bot API to the owner's chat id (the owner must have pressed Start on the bot). Free. */
export function telegramOwner(botToken: string, ownerChatId: string): Notifier {
  return {
    async notify(text) {
      const r = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: ownerChatId, text: text.slice(0, 4000), disable_web_page_preview: true }),
      });
      if (!r.ok) console.log(`notify failed ${r.status}`);
    },
  };
}
