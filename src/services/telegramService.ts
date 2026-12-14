import { DeliverySuppressed, DeliveryRejected } from './alertDelivery';
import { PushDeliveryUnconfirmed } from './pushDestination';

export async function sendTelegram(token: string, chat: string, text: string): Promise<void> {
  if (!chat || !/^[1-9]\d{0,15}$/.test(chat) || !Number.isSafeInteger(Number(chat)) ||
      chat !== process.env.ALERT_TELEGRAM_CHAT_ID || !token || token !== process.env.ALERT_TELEGRAM_BOT_TOKEN) throw new DeliverySuppressed();
  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect:'error', signal:AbortSignal.timeout(8000),
      body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true }),
    });
    const receipt = await response.json() as {ok?:boolean; error_code?:number; result?:{message_id?:number; chat?:{id?:number}}; parameters?:{retry_after?:number}} | null;
    if (response.ok && receipt?.ok === true && Number.isSafeInteger(receipt.result?.message_id)
        && (receipt.result?.message_id ?? 0) > 0 && String(receipt.result?.chat?.id) === chat) return;
    if (receipt?.ok === false && receipt.error_code === response.status && [400,401,403,404,429].includes(response.status)) {
      throw new DeliveryRejected('Telegram refused the notification', response.status === 429 ? (receipt.parameters?.retry_after ?? 60) : 0);
    }
  } catch (error) {
    if (error instanceof DeliveryRejected) throw error;
  }
  throw new PushDeliveryUnconfirmed();
}



export class TelegramService {
  static async sendTradeNotification(botToken: string, chatId: string, trade: {
    symbol: string;
    entry_price: number;
    quantity: number;
    entry_time: string;
    setup_tag?: string;
  }) {
    const message = `
📈 <b>New Trade</b>
Symbol: <code>${trade.symbol}</code>
Entry: $${trade.entry_price.toFixed(2)}
Quantity: ${trade.quantity}
Time: ${new Date(trade.entry_time).toLocaleTimeString()}
${trade.setup_tag ? `Setup: ${trade.setup_tag}` : ''}
    `.trim();

    await this.sendMessage(botToken, chatId, message);
  }

  static async sendClosureNotification(botToken: string, chatId: string, trade: {
    symbol: string;
    entry_price: number;
    exit_price: number;
    quantity: number;
    pnl: number;
    exit_time: string;
  }) {
    const emoji = trade.pnl > 0 ? '✅' : '❌';
    const message = `
${emoji} <b>Trade Closed</b>
Symbol: <code>${trade.symbol}</code>
Entry: $${trade.entry_price.toFixed(2)}
Exit: $${trade.exit_price.toFixed(2)}
Quantity: ${trade.quantity}
<b>P&L: $${trade.pnl.toFixed(2)}</b>
Time: ${new Date(trade.exit_time).toLocaleTimeString()}
    `.trim();

    await this.sendMessage(botToken, chatId, message);
  }

  static async sendDailySummary(botToken: string, chatId: string, summary: {
    date: string;
    trades: number;
    wins: number;
    losses: number;
    pnl: number;
    winRate: number;
  }) {
    const emoji = summary.pnl >= 0 ? '📊' : '⚠️';
    const message = `
${emoji} <b>Daily Summary - ${summary.date}</b>
Total Trades: ${summary.trades}
Wins: ${summary.wins}
Losses: ${summary.losses}
Win Rate: ${summary.winRate.toFixed(2)}%
<b>Daily P&L: $${summary.pnl.toFixed(2)}</b>
    `.trim();

    await this.sendMessage(botToken, chatId, message);
  }

  static async sendAlert(botToken: string, chatId: string, alert: {
    type: 'loss' | 'milestone' | 'warning';
    message: string;
  }) {
    const emojiMap = {
      loss: '⚠️',
      milestone: '🎉',
      warning: '🔔',
    };

    const fullMessage = `${emojiMap[alert.type]} <b>${alert.type.toUpperCase()}</b>\n${alert.message}`;
    await this.sendMessage(botToken, chatId, fullMessage);
  }

  private static async sendMessage(botToken: string, chatId: string, message: string) {
    await sendTelegram(botToken, chatId, message);
  }
}
