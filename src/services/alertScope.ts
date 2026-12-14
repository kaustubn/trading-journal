// Deployment-only bindings. Neither user settings nor a scheduler payload can select a recipient.
export function alertScope(env: NodeJS.ProcessEnv = process.env) {
  const id = (value?: string) => value && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(+value) ? +value : null;
  const owner = id(env.ALERT_OWNER_ID);
  const device = id(env.ALERT_PUSH_DEVICE_ID);
  const chat = id(env.ALERT_TELEGRAM_CHAT_ID) ? env.ALERT_TELEGRAM_CHAT_ID : null;
  const from = env.ALERT_NOT_BEFORE ?? '';
  const start = Date.parse(from);
  if (!owner || (!device && !chat) || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(from)
      || !Number.isFinite(start) || new Date(start).toISOString().replace('.000Z','Z') !== from) return null;
  return { owner, device, chat, start };
}
