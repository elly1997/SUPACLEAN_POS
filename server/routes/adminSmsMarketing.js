const crypto = require('crypto');
const express = require('express');
const router = express.Router();
const db = require('../database/query');
const { authenticate, requireRole } = require('../middleware/auth');
const { isPlaceholderPhone } = require('../utils/customerPhone');
const { sendSMS } = require('../utils/sms');
const { branchCustomerMatchSql } = require('../utils/customerBranch');

function toBool(value, defaultValue = true) {
  if (value === undefined || value === null) return defaultValue;
  const s = String(value).toLowerCase().trim();
  if (['1', 'true', 'yes', 'on', 'enabled'].includes(s)) return true;
  if (['0', 'false', 'no', 'off', 'disabled'].includes(s)) return false;
  return defaultValue;
}

async function dbGetAsync(sql, params = []) {
  const ret = db.get(sql, params);
  if (ret && typeof ret.then === 'function') return ret;
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) reject(err);
      else resolve(row);
    });
  });
}

async function getGlobalSmsSendingEnabled() {
  const row = await dbGetAsync('SELECT setting_value FROM settings WHERE setting_key = ?', ['sms_sending_enabled']);
  return toBool(row?.setting_value, true);
}

async function setGlobalSmsSendingEnabled(enabled, description = null) {
  const settingValue = enabled ? 'true' : 'false';
  const res = await db.run(
    'UPDATE settings SET setting_value = ?, updated_at = CURRENT_TIMESTAMP WHERE setting_key = ?',
    [settingValue, 'sms_sending_enabled']
  );

  if (res?.changes === 0) {
    await db.run(
      'INSERT INTO settings (setting_key, setting_value, description) VALUES (?, ?, ?)',
      ['sms_sending_enabled', settingValue, description || 'Globally allow SMS sending to customers']
    );
  }
}

function applyTemplateVars(template, vars = {}) {
  const t = String(template || '');
  return t.replace(/{{\s*([a-zA-Z0-9_]+)\s*}}/g, (m, key) => {
    const k = String(key).trim();
    return vars[k] ?? vars[k.toLowerCase()] ?? '';
  });
}

function normalizeAudienceTags(tags) {
  if (!tags) return [];
  if (Array.isArray(tags)) return tags.map((t) => String(t).trim()).filter(Boolean);
  const s = String(tags).trim();
  if (!s) return [];
  return s
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
}

/** Same person can have several customer records; compare numbers by their last 9 digits. */
function phoneKey(phone) {
  return String(phone || '').replace(/\D/g, '').slice(-9);
}

/** Today's date in East Africa Time (UTC+3) — one marketing message per number per day. */
function eatDay() {
  return new Date(Date.now() + 3 * 3600000).toISOString().slice(0, 10);
}

/** Only one live campaign may send at a time in this process (double-clicks, two tabs). */
let liveSendInProgress = false;

router.use(authenticate, requireRole('admin'));

// Global SMS on/off switch (admin only)
router.get('/status', async (req, res) => {
  try {
    const smsSendingEnabled = await getGlobalSmsSendingEnabled();
    res.json({ smsSendingEnabled });
  } catch (err) {
    console.error('SMS marketing status error:', err);
    res.status(500).json({ error: err.message });
  }
});

router.put('/suppress', async (req, res) => {
  try {
    const enabled = req.body?.enabled;
    if (enabled === undefined) return res.status(400).json({ error: 'Body must include { enabled: boolean }' });
    await setGlobalSmsSendingEnabled(toBool(enabled), 'Globally disable/enable SMS sending to customers');
    const smsSendingEnabled = await getGlobalSmsSendingEnabled();
    res.json({ smsSendingEnabled });
  } catch (err) {
    console.error('SMS suppress update error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Templates
router.get('/templates', async (req, res) => {
  try {
    const rows = await db.all(
      `SELECT id, name, message, is_active, created_at, updated_at
       FROM sms_marketing_templates
       ORDER BY created_at DESC`,
      []
    );
    res.json(rows || []);
  } catch (err) {
    console.error('SMS templates list error:', err);
    res.status(500).json({ error: err.message });
  }
});

router.post('/templates', async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    const message = String(req.body?.message || '').trim();
    const is_active = req.body?.is_active === undefined ? 1 : (toBool(req.body.is_active) ? 1 : 0);

    if (!name || !message) return res.status(400).json({ error: 'Both { name, message } are required' });

    const result = await db.run(
      `INSERT INTO sms_marketing_templates (name, message, is_active)
       VALUES (?, ?, ?) RETURNING id`,
      [name, message, is_active]
    );

    const id = result?.row?.id ?? result?.lastID;
    res.status(201).json({ id });
  } catch (err) {
    console.error('SMS template create error:', err);
    res.status(500).json({ error: err.message });
  }
});

router.put('/templates/:id', async (req, res) => {
  try {
    const id = req.params.id;
    const name = req.body?.name !== undefined ? String(req.body.name || '').trim() : null;
    const message = req.body?.message !== undefined ? String(req.body.message || '').trim() : null;
    const is_active =
      req.body?.is_active === undefined ? null : (toBool(req.body.is_active) ? 1 : 0);

    if (name === null && message === null && is_active === null) {
      return res.status(400).json({ error: 'Provide at least one field: name, message, is_active' });
    }

    const sets = [];
    const params = [];
    if (name !== null) { sets.push('name = ?'); params.push(name); }
    if (message !== null) { sets.push('message = ?'); params.push(message); }
    if (is_active !== null) { sets.push('is_active = ?'); params.push(is_active); }

    params.push(id);

    const result = await db.run(
      `UPDATE sms_marketing_templates SET ${sets.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      params
    );
    if (result?.changes === 0) return res.status(404).json({ error: 'Template not found' });

    res.json({ ok: true });
  } catch (err) {
    console.error('SMS template update error:', err);
    res.status(500).json({ error: err.message });
  }
});

router.get('/campaigns', async (req, res) => {
  try {
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '30', 10) || 30));
    const rows = await db.all(
      `SELECT id, name, template_id, audience_tags, audience_all, recipient_count,
              sent_count, suppressed_count, skipped_duplicate_count, failed_count,
              status, dry_run, created_by, created_at, updated_at
       FROM sms_marketing_campaigns
       ORDER BY created_at DESC
       LIMIT ?`,
      [limit]
    );
    res.json(rows || []);
  } catch (err) {
    console.error('SMS campaigns list error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Marketing send
router.post('/send', async (req, res) => {
  let holdsSendLock = false;
  let campaignId = null;
  let liveCampaignOpen = false;
  try {
    const templateId = req.body?.template_id;
    const tags = normalizeAudienceTags(req.body?.tags || req.body?.tag);
    const audienceAll = !!req.body?.audience_all;
    const segment = String(req.body?.segment || '').trim().toLowerCase(); // dormant_30|dormant_60|dormant_90|gold|platinum|near_tier|high_balance
    const dryRun = req.body?.dry_run === true || req.body?.dry_run === 'true';
    const noLimit = req.body?.no_limit === true || req.body?.no_limit === 'true';
    const limit = Math.min(500, Math.max(1, parseInt(req.body?.limit || '200', 10) || 200));
    const campaignName = String(req.body?.name || 'SMS marketing campaign').trim();
    const branchIdRaw = req.body?.branch_id;
    const branchId =
      branchIdRaw === undefined || branchIdRaw === null || branchIdRaw === '' ? null : Number(branchIdRaw);

    if (!templateId) return res.status(400).json({ error: 'template_id is required' });
    if (branchId !== null && (!Number.isInteger(branchId) || branchId <= 0)) {
      return res.status(400).json({ error: 'branch_id must be a valid branch' });
    }
    if (!audienceAll && tags.length === 0 && !segment && branchId === null) {
      return res.status(400).json({
        error: 'Provide audience_all, tags, a loyalty segment (dormant_30/60/90, gold, platinum, near_tier, high_balance), or a branch',
      });
    }

    const template = await db.get(
      `SELECT id, name, message, is_active
       FROM sms_marketing_templates
       WHERE id = ?`,
      [templateId]
    );
    if (!template) return res.status(404).json({ error: 'Template not found' });
    if (template.is_active !== 1 && template.is_active !== true) {
      return res.status(400).json({ error: 'Template is not active' });
    }

    let branch = null;
    if (branchId !== null) {
      branch = await db.get('SELECT id, name FROM branches WHERE id = ?', [branchId]);
      if (!branch) return res.status(404).json({ error: 'Branch not found' });
    }

    if (!dryRun) {
      // Single-flight: refuse a second live send while one is running (double click,
      // second tab, retry after a timeout). Checked in-process first, then in the
      // database so a second server instance also sees it.
      if (liveSendInProgress) {
        return res.status(409).json({
          error: 'A campaign is already sending. Wait for it to finish before sending another.',
        });
      }
      liveSendInProgress = true;
      holdsSendLock = true;

      const running = await db.get(
        `SELECT id FROM sms_marketing_campaigns
         WHERE dry_run = 0
           AND status = 'sending'
           AND created_at > (CURRENT_TIMESTAMP - INTERVAL '30 minutes')
         LIMIT 1`,
        []
      );
      if (running) {
        return res.status(409).json({
          error: 'A campaign is already sending. Wait for it to finish before sending another.',
        });
      }
    }

    const createdBy = req.user?.fullName || req.user?.username || 'Admin';
    const audienceParts = [];
    if (branch) audienceParts.push(`branch:${branch.name}`);
    if (tags.length > 0) audienceParts.push(tags.join(','));
    else if (segment) audienceParts.push(`segment:${segment}`);
    const audienceTagsString = audienceParts.length > 0 ? audienceParts.join(' + ') : null;
    // A branch-scoped campaign is labelled by branch, not "All".
    const audienceAllStored = audienceAll && !branch;

    const campaignInsert = await db.run(
      `INSERT INTO sms_marketing_campaigns
         (name, template_id, audience_tags, audience_all, recipient_count, status, dry_run, created_by)
       VALUES
         (?, ?, ?, ?, 0, ?, ?, ?) RETURNING id`,
      [
        campaignName,
        templateId,
        audienceTagsString,
        audienceAllStored ? 1 : 0,
        dryRun ? 'dry_run' : 'sending',
        dryRun ? 1 : 0,
        createdBy,
      ]
    );
    campaignId = campaignInsert?.row?.id ?? campaignInsert?.lastID;
    liveCampaignOpen = !dryRun;

    // Eligible recipients (customer opt-out + valid phone).
    let query = `
      SELECT c.id, c.name, c.phone,
             COALESCE(lp.current_points, 0) AS current_points,
             COALESCE(lp.lifetime_points, 0) AS lifetime_points,
             COALESCE(lp.tier, 'Bronze') AS tier
      FROM customers c
      LEFT JOIN loyalty_points lp ON lp.customer_id = c.id
      WHERE COALESCE(c.sms_notifications_enabled, 1) != 0
        AND c.phone IS NOT NULL
        AND TRIM(c.phone) <> ''
        AND c.phone NOT LIKE 'NO-PHONE:%'
    `;
    const params = [];

    if (!audienceAll && tags.length > 0) {
      const tagClauses = tags.map(() => 'LOWER(COALESCE(c.tags, \'\')) LIKE ?').join(' OR ');
      query += ` AND (${tagClauses})`;
      tags.forEach((t) => params.push(`%${String(t).toLowerCase()}%`));
    }

    if (segment === 'gold') {
      query += ` AND COALESCE(lp.tier, 'Bronze') = 'Gold'`;
    } else if (segment === 'platinum') {
      query += ` AND COALESCE(lp.tier, 'Bronze') = 'Platinum'`;
    } else if (segment === 'high_balance') {
      query += ` AND COALESCE(lp.current_points, 0) >= 20`;
    } else if (segment === 'near_tier') {
      query += ` AND (
        (COALESCE(lp.lifetime_points, 0) >= 450 AND COALESCE(lp.lifetime_points, 0) < 500)
        OR (COALESCE(lp.lifetime_points, 0) >= 1800 AND COALESCE(lp.lifetime_points, 0) < 2000)
        OR (COALESCE(lp.lifetime_points, 0) >= 6750 AND COALESCE(lp.lifetime_points, 0) < 7500)
      )`;
    } else if (segment === 'dormant_30' || segment === 'dormant_60' || segment === 'dormant_90') {
      const days = segment === 'dormant_30' ? 30 : segment === 'dormant_60' ? 60 : 90;
      query += `
        AND EXISTS (
          SELECT 1 FROM orders o
          WHERE o.customer_id = c.id AND COALESCE(o.is_voided, FALSE) = FALSE
        )
        AND NOT EXISTS (
          SELECT 1 FROM orders o2
          WHERE o2.customer_id = c.id
            AND COALESCE(o2.is_voided, FALSE) = FALSE
            AND COALESCE(o2.collected_date, o2.order_date) >= (CURRENT_TIMESTAMP - INTERVAL '${days} days')
        )`;
    }

    if (branch) {
      // Same branch rule the rest of the app uses: saved at this branch, or
      // an older customer record that already has orders at this branch.
      query += ` AND ${branchCustomerMatchSql('c')}`;
      params.push(branch.id, branch.id);
    }

    // Newest customers first.
    query += ` ORDER BY c.created_at DESC, c.id DESC`;

    const candidateRows = await db.all(query, params);

    // One SMS per phone number: customers saved twice (e.g. at two branches) with the same
    // number are collapsed to the newest record. The cap (if any) is applied AFTER this,
    // so "200" means 200 different numbers.
    const seenPhones = new Set();
    const recipients = [];
    let duplicatePhonesRemoved = 0;
    for (const row of candidateRows || []) {
      if (!noLimit && recipients.length >= limit) break;
      if (isPlaceholderPhone(row.phone)) continue;
      const key = phoneKey(row.phone);
      if (!key) continue;
      if (seenPhones.has(key)) {
        duplicatePhonesRemoved += 1;
        continue;
      }
      seenPhones.add(key);
      recipients.push(row);
    }

    if (recipients.length === 0) {
      await db.run(
        `UPDATE sms_marketing_campaigns
         SET recipient_count = 0, status = 'completed', updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [campaignId]
      );
      liveCampaignOpen = false;
      return res.json({ campaign_id: campaignId, recipient_count: 0 });
    }

    const recipientCount = recipients.length;

    if (dryRun) {
      await db.run(
        `UPDATE sms_marketing_campaigns
         SET recipient_count = ?, status = 'dry_run', updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [recipientCount, campaignId]
      );
      return res.json({
        campaign_id: campaignId,
        dry_run: true,
        recipient_count: recipientCount,
        duplicate_phones_removed: duplicatePhonesRemoved,
      });
    }

    // Same message text, same number, same day => only ever one SMS, no matter how many
    // campaigns, clicks, or server instances try. Enforced in the database (see
    // uq_notifications_marketing_once) and re-checked in sendSMS.
    const messageHash = crypto
      .createHash('md5')
      .update(String(template.message || ''))
      .digest('hex')
      .slice(0, 12);
    const marketingDedupeKey = `mkt:${messageHash}:${eatDay()}`;

    let sentCount = 0;
    let suppressedCount = 0;
    let skippedDuplicateCount = duplicatePhonesRemoved;
    let failedCount = 0;

    for (const customer of recipients) {
      const phone = customer?.phone;
      if (!phone || isPlaceholderPhone(phone)) continue;

      const message = applyTemplateVars(template.message, {
        name: customer.name,
        customer_name: customer.name,
        points: customer.current_points ?? 0,
        tier: customer.tier || 'Bronze',
        lifetime_points: customer.lifetime_points ?? 0,
      });

      const result = await sendSMS(phone, message, {
        customerId: customer.id,
        notificationType: 'sms_marketing',
        dedupeKey: marketingDedupeKey,
      });

      if (result?.smsSuppressed) {
        suppressedCount += 1;
      } else if (result?.skippedDuplicate) {
        skippedDuplicateCount += 1;
      } else if (result?.success) {
        sentCount += 1;
      } else {
        failedCount += 1;
      }
    }

    await db.run(
      `UPDATE sms_marketing_campaigns
       SET recipient_count = ?,
           sent_count = ?,
           suppressed_count = ?,
           skipped_duplicate_count = ?,
           failed_count = ?,
           status = 'completed',
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [recipientCount, sentCount, suppressedCount, skippedDuplicateCount, failedCount, campaignId]
    );
    liveCampaignOpen = false;

    res.json({
      campaign_id: campaignId,
      recipient_count: recipientCount,
      sent_count: sentCount,
      suppressed_count: suppressedCount,
      skipped_duplicate_count: skippedDuplicateCount,
      failed_count: failedCount,
      duplicate_phones_removed: duplicatePhonesRemoved,
    });
  } catch (err) {
    console.error('SMS marketing send error:', err);
    if (liveCampaignOpen && campaignId) {
      // Don't leave a crashed campaign stuck on "sending".
      try {
        await db.run(
          `UPDATE sms_marketing_campaigns SET status = 'failed', updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
          [campaignId]
        );
      } catch (_) { /* ignore */ }
    }
    res.status(500).json({ error: err.message });
  } finally {
    if (holdsSendLock) liveSendInProgress = false;
  }
});

module.exports = router;

