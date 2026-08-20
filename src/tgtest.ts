import { config } from "./config.js";
import { Notifier } from "./telegram.js";

// Verifies Telegram wiring. With only a token set, it lists the chats that have
// messaged your bot so you can find TELEGRAM_CHAT_ID.

if (!config.telegramBotToken) {
  console.error(
    "\n  TELEGRAM_BOT_TOKEN is not set.\n\n" +
      "  1. Open Telegram and message @BotFather\n" +
      "  2. Send /newbot and follow the prompts\n" +
      "  3. Put the token it gives you in .env as TELEGRAM_BOT_TOKEN\n" +
      "  4. Send any message to your new bot, then run this again\n",
  );
  process.exit(1);
}

const api = `https://api.telegram.org/bot${config.telegramBotToken}`;

const me = (await (await fetch(`${api}/getMe`)).json()) as {
  ok: boolean;
  result?: { username?: string };
  description?: string;
};
if (!me.ok) {
  console.error(`\n  Token rejected by Telegram: ${me.description}\n`);
  process.exit(1);
}
console.log(`\n  Bot OK: @${me.result?.username}`);

if (!config.telegramChatId) {
  const updates = (await (await fetch(`${api}/getUpdates`)).json()) as {
    result?: { message?: { chat?: { id: number; title?: string; username?: string; type: string } } }[];
  };
  const chats = new Map<number, string>();
  for (const u of updates.result ?? []) {
    const chat = u.message?.chat;
    if (chat) chats.set(chat.id, `${chat.type}: ${chat.title ?? chat.username ?? "(direct)"}`);
  }
  if (!chats.size) {
    console.error(
      "\n  TELEGRAM_CHAT_ID is not set and no chats found.\n" +
        `  Send any message to @${me.result?.username} in Telegram, then run this again.\n`,
    );
    process.exit(1);
  }
  console.log("\n  Chats that have messaged this bot — pick one for TELEGRAM_CHAT_ID:\n");
  for (const [id, label] of chats) console.log(`    ${id}   ${label}`);
  console.log("");
  process.exit(0);
}

const notifier = new Notifier({
  botToken: config.telegramBotToken,
  chatId: config.telegramChatId,
  prefix: config.telegramPrefix,
});
notifier.send(
  "✅ <b>TELEGRAM CONNECTED</b>\nYou will receive target moves and bot trades here.",
);
await notifier.flush();
console.log(`  Test message sent to chat ${config.telegramChatId}. Check Telegram.\n`);
