import { Router } from 'express';
import { TelegramBotService } from '../../services/telegramBot.service.js';

const router = Router();

router.post('/webhook', async (req, res) => {
  try {
    const result = await TelegramBotService.processUpdate(req.body);
    return res.status(200).json({ ok: true, ...result });
  } catch (err: any) {
    console.warn('[TelegramWebhook] Error processing update:', err?.message || err);
    return res.status(200).json({ ok: false });
  }
});

export default router;
