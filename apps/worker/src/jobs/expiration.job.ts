import mongoose from 'mongoose';
import { Redis } from 'ioredis';
import { request } from 'undici';

async function sendWorkerTelegram(chatId: string | undefined, text: string) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token || !chatId) return;
  try {
    await request(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML' }),
    });
  } catch {}
}

export async function runExpirationJob(redis: Redis) {
  try {
    const db = mongoose.connection.db;
    if (!db) return;

    const now = new Date();

    // 1. Mark expired accounts
    const expiredCustomers = await db
      .collection('customers')
      .find({
        status: 'active',
        expiresAt: { $lte: now },
      })
      .toArray();

    if (expiredCustomers.length > 0) {
      console.log(`[ExpirationJob] Found ${expiredCustomers.length} expired customer accounts. Updating...`);
      for (const customer of expiredCustomers) {
        await db.collection('customers').updateOne(
          { _id: customer._id },
          { $set: { status: 'expired', updatedAt: now } }
        );

        await redis.del(`customer:${customer._id}`);
        await sendWorkerTelegram(
          customer.telegramChatId || process.env.TELEGRAM_CHAT_ID,
          `⏰ <b>Account Expired:</b> <code>${customer.username}</code> has expired and been suspended from API access.`
        );
        console.log(`[ExpirationJob] Account ${customer.username} marked as expired.`);
      }
    }

    // 2. Automated 3-day & 1-day expiry nudges
    const threeDaysFromNow = new Date(now.getTime() + 3 * 86400000);
    const soonExpiring = await db
      .collection('customers')
      .find({
        status: 'active',
        expiresAt: { $gt: now, $lte: threeDaysFromNow },
      })
      .toArray();

    for (const customer of soonExpiring) {
      const custId = customer._id.toString();
      const msLeft = new Date(customer.expiresAt).getTime() - now.getTime();
      const daysLeft = Math.ceil(msLeft / 86400000);
      const bucket = daysLeft <= 1 ? '1d' : '3d';
      const nudgeKey = `nudge:expiry:${custId}:${bucket}`;

      const alreadySent = await redis.get(nudgeKey).catch(() => null);
      if (alreadySent) continue;

      await redis.set(nudgeKey, '1', 'EX', 86400).catch(() => {});

      const msg = `⚠️ <b>License Expiring Soon:</b> Account <code>${customer.username}</code> expires in ${daysLeft} day(s). Renew to avoid interruption.`;
      await sendWorkerTelegram(process.env.TELEGRAM_CHAT_ID, msg);
      if (customer.telegramChatId) {
        await sendWorkerTelegram(customer.telegramChatId, msg);
      }

      // Inject 24h in-response announcement nudge for final day
      if (bucket === '1d') {
        await db.collection('announcements').insertOne({
          announcementId: `ANN-EXP-${custId.slice(-6)}-${now.toISOString().slice(0, 10)}`,
          title: 'Subscription Expiring Within 24 Hours',
          message: `Your API license for ${customer.username} expires within 24 hours. Please renew to prevent service interruption.`,
          type: 'billing',
          severity: 'warning',
          status: 'active',
          priority: 90,
          targetScope: 'client',
          targetClientId: custId,
          acknowledgmentRequired: false,
          publishedAt: now,
          expiresAt: new Date(customer.expiresAt),
          createdBy: 'worker:expiration_nudge',
          createdAt: now,
          updatedAt: now,
        }).catch(() => {});
        await redis.del('gateway:announcements:active').catch(() => {});
      }
    }

    // 3. Automated 80% / 95% daily quota warning nudges
    const today = now.toISOString().slice(0, 10);
    const dailyUsage = await db
      .collection('usage_daily')
      .aggregate([
        { $match: { date: today } },
        { $group: { _id: '$customerId', total: { $sum: '$requestCount' } } },
      ])
      .toArray();

    for (const row of dailyUsage) {
      if (!row._id || !mongoose.Types.ObjectId.isValid(row._id)) continue;
      const customer = await db.collection('customers').findOne({ _id: new mongoose.Types.ObjectId(row._id), status: 'active' });
      if (!customer || !customer.dailyRequestLimit) continue;

      const pct = (row.total / customer.dailyRequestLimit) * 100;
      const threshold = pct >= 95 ? 95 : pct >= 80 ? 80 : 0;
      if (!threshold) continue;

      const qKey = `nudge:quota:${row._id}:${today}:${threshold}`;
      const sent = await redis.get(qKey).catch(() => null);
      if (sent) continue;

      await redis.set(qKey, '1', 'EX', 86400).catch(() => {});
      const qMsg = `📊 <b>Quota Alert (${threshold}%):</b> Client <code>${customer.username}</code> has used ${row.total}/${customer.dailyRequestLimit} daily requests.`;
      await sendWorkerTelegram(process.env.TELEGRAM_CHAT_ID, qMsg);
      if (customer.telegramChatId) {
        await sendWorkerTelegram(customer.telegramChatId, qMsg);
      }
    }
  } catch (err) {
    console.error('[ExpirationJob] Error running job:', err);
  }
}
