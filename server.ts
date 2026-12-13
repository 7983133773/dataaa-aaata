import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { extractNumbersFromCsvOrTxt, parsePhoneNumbers } from './src/server/phone.ts';
import {
  cancelActiveDispatches,
  cancelScheduledJob,
  clearDispatchLogs,
  createScheduledJob,
  deleteScheduledJob,
  deleteTemplate,
  enqueueDispatch,
  getActiveCampaigns,
  getDispatchLogs,
  initScheduler,
  listScheduledJobs,
  listTemplates,
  upsertTemplate,
} from './src/server/queue.ts';
import { generateHumanChatReply, resetAllAiChatMemory } from './src/server/aiChat.ts';
import {
  addSavedMedia,
  clearAutoReplyHistory,
  clearSessionRestriction,
  deleteSavedMedia,
  getEffectiveTelegramToken,
  getSavedMediaBuffer,
  isValidMediaId,
  isValidSessionId,
  loadMediaIndex,
  loadSettings,
  maskTelegramToken,
  normalizeOwnerPhoneList,
  normalizeTelegramChatIdList,
  saveSettings,
} from './src/server/store.ts';
import {
  getTelegramBotRuntimeState,
  initTelegramBot,
  reloadTelegramBot,
} from './src/server/telegramBot.ts';
import type { AppSettings, AppSettingsPublic } from './src/server/types.ts';
import { STYLE_PRESETS, type MessageStylePreset } from './src/shared/styles.ts';
import { initWhatsAppBot } from './src/server/waBot.ts';
import {
  connectWhatsAppByPhone,
  createWhatsAppSession,
  getWhatsAppSession,
  initWhatsAppManager,
  listWhatsAppSessions,
  reconnectWhatsAppSession,
  removeWhatsAppSession,
  requestSessionPairingCode,
} from './src/server/whatsapp.ts';

const PORT = 3000;
const VALID_PRESET_IDS = new Set<string>(STYLE_PRESETS.map((p) => p.id));

function toPublicSettings(settings: AppSettings): AppSettingsPublic {
  const { telegramBotToken: _rawToken, ...rest } = settings;
  const effectiveToken = getEffectiveTelegramToken(settings);
  const tgRuntime = getTelegramBotRuntimeState();
  return {
    ...rest,
    telegramConfigured: Boolean(effectiveToken),
    telegramBotTokenMasked: maskTelegramToken(effectiveToken),
    telegramBotUsername: tgRuntime.username,
    telegramBotStatus: tgRuntime.status,
    telegramBotError: tgRuntime.error,
  };
}

async function bootstrap(): Promise<void> {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '12mb' }));

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/api/state', (_req, res) => {
    res.json({
      sessions: listWhatsAppSessions(),
      settings: toPublicSettings(loadSettings()),
      campaigns: getActiveCampaigns(),
      logs: getDispatchLogs(),
      templates: listTemplates(),
      schedules: listScheduledJobs(),
      media: loadMediaIndex(),
    });
  });

  app.get('/api/media', (_req, res) => {
    res.json({ media: loadMediaIndex() });
  });

  app.post(
    '/api/media',
    express.raw({
      type: [
        'image/jpeg',
        'image/jpg',
        'image/png',
        'image/webp',
        'video/mp4',
        'video/quicktime',
        'video/webm',
        'application/pdf',
        'application/octet-stream',
      ],
      limit: '26mb',
    }),
    (req, res) => {
      if (!Buffer.isBuffer(req.body) || req.body.byteLength === 0) {
        res.status(400).json({ error: 'Select a valid photo, video, or PDF file to upload.' });
        return;
      }
      const rawName = typeof req.headers['x-media-name'] === 'string' ? req.headers['x-media-name'] : '';
      let decodedName = '';
      try {
        decodedName = decodeURIComponent(rawName).trim();
      } catch {
        decodedName = rawName.trim();
      }
      const headerMime =
        typeof req.headers['x-media-mime'] === 'string' && req.headers['x-media-mime'].trim()
          ? req.headers['x-media-mime'].trim()
          : typeof req.headers['content-type'] === 'string'
            ? req.headers['content-type']
            : 'image/jpeg';

      try {
        const item = addSavedMedia(decodedName, req.body, headerMime);
        res.json({ item });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to save media.' });
      }
    }
  );

  app.delete('/api/media/:id', (req, res) => {
    const mediaId = String(req.params.id || '');
    if (!isValidMediaId(mediaId)) {
      res.status(400).json({ error: 'Invalid media ID.' });
      return;
    }
    const ok = deleteSavedMedia(mediaId);
    if (!ok) {
      res.status(404).json({ error: 'Saved media not found.' });
      return;
    }
    res.json({ ok: true });
  });

  app.get('/api/media/:id/file', (req, res) => {
    const mediaId = String(req.params.id || '');
    if (!isValidMediaId(mediaId)) {
      res.status(400).json({ error: 'Invalid media ID.' });
      return;
    }
    const found = getSavedMediaBuffer(mediaId);
    if (!found) {
      res.status(404).json({ error: 'Saved media not found.' });
      return;
    }
    const total = found.buffer.byteLength;
    res.setHeader('Content-Type', found.item.mimeType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, max-age=300');

    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (match) {
        const start = match[1] ? Number.parseInt(match[1], 10) : 0;
        const end = match[2] ? Math.min(total - 1, Number.parseInt(match[2], 10)) : total - 1;
        if (start >= 0 && start <= end && end < total) {
          res.status(206);
          res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
          res.setHeader('Content-Length', String(end - start + 1));
          res.send(found.buffer.subarray(start, end + 1));
          return;
        }
      }
    }

    res.setHeader('Content-Length', String(total));
    res.send(found.buffer);
  });

  app.post('/api/sessions/connect-phone', async (req, res) => {
    const phoneNumber = typeof req.body?.phoneNumber === 'string' ? req.body.phoneNumber : '';
    const label = typeof req.body?.label === 'string' ? req.body.label : undefined;
    try {
      const result = await connectWhatsAppByPhone(phoneNumber, label);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Could not generate pairing code.' });
    }
  });

  app.post('/api/sessions', async (req, res) => {
    const label = typeof req.body?.label === 'string' ? req.body.label.trim() : '';
    if (!label || label.length > 48) {
      res.status(400).json({ error: 'Session label is required (max 48 characters).' });
      return;
    }
    try {
      const session = await createWhatsAppSession(label);
      res.json({ session });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to create session.' });
    }
  });

  app.post('/api/sessions/:id/reconnect', async (req, res) => {
    const sessionId = String(req.params.id || '');
    if (!isValidSessionId(sessionId)) {
      res.status(400).json({ error: 'Invalid session ID.' });
      return;
    }
    try {
      const session = await reconnectWhatsAppSession(sessionId);
      res.json({ session });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Session not found.' });
    }
  });

  app.post('/api/sessions/:id/pair', async (req, res) => {
    const sessionId = String(req.params.id || '');
    const phoneNumber = typeof req.body?.phoneNumber === 'string' ? req.body.phoneNumber : '';
    if (!isValidSessionId(sessionId)) {
      res.status(400).json({ error: 'Invalid session ID.' });
      return;
    }
    try {
      const code = await requestSessionPairingCode(sessionId, phoneNumber);
      res.json({ pairingCode: code });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Pairing code request failed.' });
    }
  });

  app.post('/api/sessions/:id/clear-restriction', (req, res) => {
    const sessionId = String(req.params.id || '');
    if (!isValidSessionId(sessionId)) {
      res.status(400).json({ error: 'Invalid session ID.' });
      return;
    }
    clearSessionRestriction(sessionId);
    const session = getWhatsAppSession(sessionId);
    if (!session) {
      res.status(404).json({ error: 'Session not found.' });
      return;
    }
    res.json({ session });
  });

  app.delete('/api/sessions/:id', async (req, res) => {
    const sessionId = String(req.params.id || '');
    if (!isValidSessionId(sessionId)) {
      res.status(400).json({ error: 'Invalid session ID.' });
      return;
    }
    try {
      await removeWhatsAppSession(sessionId);
      res.json({ ok: true });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Session not found.' });
    }
  });

  app.post('/api/settings', async (req, res) => {
    const current = loadSettings();
    const defaultCountryCode =
      typeof req.body?.defaultCountryCode === 'string' && /^\d{1,4}$/.test(req.body.defaultCountryCode.trim())
        ? req.body.defaultCountryCode.trim()
        : current.defaultCountryCode;

    const defaultDelayMs =
      typeof req.body?.defaultDelayMs === 'number' &&
      req.body.defaultDelayMs >= 50 &&
      req.body.defaultDelayMs <= 60000
        ? Math.round(req.body.defaultDelayMs)
        : current.defaultDelayMs;

    const waBotEnabled =
      typeof req.body?.waBotEnabled === 'boolean' ? req.body.waBotEnabled : current.waBotEnabled;

    const rawPrefix =
      typeof req.body?.waCommandPrefix === 'string' ? req.body.waCommandPrefix.trim() : current.waCommandPrefix;
    const waCommandPrefix =
      rawPrefix.length >= 1 && rawPrefix.length <= 2 && !/\s/.test(rawPrefix) ? rawPrefix : current.waCommandPrefix;

    const waOwnerNumbers =
      req.body?.waOwnerNumbers !== undefined
        ? normalizeOwnerPhoneList(req.body.waOwnerNumbers, defaultCountryCode)
        : current.waOwnerNumbers;

    const autoReplyEnabled =
      typeof req.body?.autoReplyEnabled === 'boolean' ? req.body.autoReplyEnabled : current.autoReplyEnabled;

    const autoReplyMessage =
      typeof req.body?.autoReplyMessage === 'string' && req.body.autoReplyMessage.trim().length > 0
        ? req.body.autoReplyMessage.slice(0, 2000)
        : current.autoReplyMessage;

    let autoReplyMediaId = current.autoReplyMediaId;
    if (req.body?.autoReplyMediaId === null || req.body?.autoReplyMediaId === '') {
      autoReplyMediaId = null;
    } else if (typeof req.body?.autoReplyMediaId === 'string') {
      const candidate = req.body.autoReplyMediaId.trim();
      if (!isValidMediaId(candidate) || !getSavedMediaBuffer(candidate)) {
        res.status(400).json({ error: 'Selected welcome media was not found.' });
        return;
      }
      autoReplyMediaId = candidate;
    }

    const rawStyle =
      typeof req.body?.autoReplyStylePreset === 'string' ? req.body.autoReplyStylePreset : current.autoReplyStylePreset;
    const autoReplyStylePreset: MessageStylePreset = VALID_PRESET_IDS.has(rawStyle)
      ? (rawStyle as MessageStylePreset)
      : current.autoReplyStylePreset;

    const rawCooldown = req.body?.autoReplyCooldownMinutes;
    const autoReplyCooldownMinutes =
      typeof rawCooldown === 'number' && Number.isFinite(rawCooldown) && rawCooldown >= -1 && rawCooldown <= 43200
        ? Math.round(rawCooldown)
        : current.autoReplyCooldownMinutes;

    const autoReplyIncludeGroups =
      typeof req.body?.autoReplyIncludeGroups === 'boolean'
        ? req.body.autoReplyIncludeGroups
        : current.autoReplyIncludeGroups;

    const aiChatEnabled =
      typeof req.body?.aiChatEnabled === 'boolean' ? req.body.aiChatEnabled : current.aiChatEnabled;

    const aiChatPersona =
      typeof req.body?.aiChatPersona === 'string' && req.body.aiChatPersona.trim().length > 0
        ? req.body.aiChatPersona.trim().slice(0, 1200)
        : current.aiChatPersona;

    const aiChatIncludeGroups =
      typeof req.body?.aiChatIncludeGroups === 'boolean'
        ? req.body.aiChatIncludeGroups
        : current.aiChatIncludeGroups;

    const safeModeEnabled =
      typeof req.body?.safeModeEnabled === 'boolean'
        ? req.body.safeModeEnabled
        : current.safeModeEnabled;

    const safeMinDelayMs =
      typeof req.body?.safeMinDelayMs === 'number' &&
      req.body.safeMinDelayMs >= 2000 &&
      req.body.safeMinDelayMs <= 60000
        ? Math.round(req.body.safeMinDelayMs)
        : current.safeMinDelayMs;

    const safeBatchSize =
      typeof req.body?.safeBatchSize === 'number' &&
      req.body.safeBatchSize >= 3 &&
      req.body.safeBatchSize <= 50
        ? Math.round(req.body.safeBatchSize)
        : current.safeBatchSize;

    const safeBatchPauseMs =
      typeof req.body?.safeBatchPauseMs === 'number' &&
      req.body.safeBatchPauseMs >= 5000 &&
      req.body.safeBatchPauseMs <= 180000
        ? Math.round(req.body.safeBatchPauseMs)
        : current.safeBatchPauseMs;

    const safeHourlyLimit =
      typeof req.body?.safeHourlyLimit === 'number' &&
      req.body.safeHourlyLimit >= 5 &&
      req.body.safeHourlyLimit <= 200
        ? Math.round(req.body.safeHourlyLimit)
        : current.safeHourlyLimit;

    const safeDailyLimit =
      typeof req.body?.safeDailyLimit === 'number' &&
      req.body.safeDailyLimit >= 10 &&
      req.body.safeDailyLimit <= 500
        ? Math.round(req.body.safeDailyLimit)
        : current.safeDailyLimit;

    const safeTypingSimulation =
      typeof req.body?.safeTypingSimulation === 'boolean'
        ? req.body.safeTypingSimulation
        : current.safeTypingSimulation;

    const safeAutoVariation =
      typeof req.body?.safeAutoVariation === 'boolean'
        ? req.body.safeAutoVariation
        : current.safeAutoVariation;

    const telegramBotEnabled =
      typeof req.body?.telegramBotEnabled === 'boolean'
        ? req.body.telegramBotEnabled
        : current.telegramBotEnabled;

    let telegramBotToken = current.telegramBotToken;
    if (req.body?.clearTelegramToken === true || req.body?.telegramBotToken === '__CLEAR__') {
      telegramBotToken = '';
    } else if (typeof req.body?.telegramBotToken === 'string') {
      const candidateToken = req.body.telegramBotToken.trim();
      if (candidateToken && !candidateToken.includes('...')) {
        if (!/^\d{5,16}:[A-Za-z0-9_-]{20,}$/.test(candidateToken)) {
          res.status(400).json({
            error:
              'Invalid Telegram Bot Token format. Paste the full token from @BotFather (e.g. 123456789:AA...).',
          });
          return;
        }
        telegramBotToken = candidateToken.slice(0, 200);
      }
    }

    const telegramAllowedChatIds =
      req.body?.telegramAllowedChatIds !== undefined
        ? normalizeTelegramChatIdList(req.body.telegramAllowedChatIds)
        : current.telegramAllowedChatIds;

    const updated: AppSettings = {
      defaultCountryCode,
      defaultDelayMs,
      safeModeEnabled,
      safeMinDelayMs,
      safeBatchSize,
      safeBatchPauseMs,
      safeHourlyLimit,
      safeDailyLimit,
      safeTypingSimulation,
      safeAutoVariation,
      waBotEnabled,
      waCommandPrefix,
      waOwnerNumbers,
      autoReplyEnabled,
      autoReplyMessage,
      autoReplyMediaId,
      autoReplyStylePreset,
      autoReplyCooldownMinutes,
      autoReplyIncludeGroups,
      aiChatEnabled,
      aiChatPersona,
      aiChatIncludeGroups,
      telegramBotEnabled,
      telegramBotToken,
      telegramAllowedChatIds,
    };

    saveSettings(updated);
    if (updated.aiChatPersona !== current.aiChatPersona) {
      resetAllAiChatMemory();
    }

    const telegramChanged =
      updated.telegramBotEnabled !== current.telegramBotEnabled ||
      updated.telegramBotToken !== current.telegramBotToken ||
      req.body?.clearTelegramToken === true ||
      JSON.stringify(updated.telegramAllowedChatIds) !== JSON.stringify(current.telegramAllowedChatIds);

    if (telegramChanged) {
      await reloadTelegramBot();
    }

    res.json({ settings: toPublicSettings(updated) });
  });

  app.post('/api/autoreply/reset', (_req, res) => {
    clearAutoReplyHistory();
    res.json({ ok: true });
  });

  app.post('/api/ai/test', async (req, res) => {
    const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    const persona =
      typeof req.body?.persona === 'string' && req.body.persona.trim()
        ? req.body.persona.trim().slice(0, 1200)
        : undefined;
    const contactName =
      typeof req.body?.contactName === 'string' && req.body.contactName.trim()
        ? req.body.contactName.trim().slice(0, 60)
        : 'Friend';
    if (!message) {
      res.status(400).json({ error: 'Type a message to test AI Human Chat.' });
      return;
    }
    try {
      const reply = await generateHumanChatReply({
        contactKey: 'web_preview:sandbox',
        incomingText: message.slice(0, 1000),
        contactName,
        accountName: 'WhatsApp Assistant',
        personaOverride: persona,
        persistHistory: true,
      });
      res.json({ reply });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Failed to generate AI human reply.',
      });
    }
  });

  app.post('/api/ai/reset', (req, res) => {
    const scope = typeof req.body?.scope === 'string' ? req.body.scope : 'all';
    const cleared = scope === 'preview' ? resetAllAiChatMemory('web_preview:sandbox') : resetAllAiChatMemory();
    res.json({ ok: true, cleared });
  });

  app.post('/api/parse-numbers', (req, res) => {
    const raw = typeof req.body?.raw === 'string' ? req.body.raw : '';
    const mode = req.body?.mode === 'csv' ? 'csv' : 'text';
    const settings = loadSettings();
    const results =
      mode === 'csv'
        ? extractNumbersFromCsvOrTxt(raw, settings.defaultCountryCode)
        : parsePhoneNumbers(raw, settings.defaultCountryCode);
    res.json({ results });
  });

  app.post('/api/dispatch', (req, res) => {
    const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId.trim() : '';
    const rawNumbers = typeof req.body?.rawNumbers === 'string' ? req.body.rawNumbers : '';
    const message = typeof req.body?.message === 'string' ? req.body.message : '';
    const mediaId = typeof req.body?.mediaId === 'string' && req.body.mediaId.trim() ? req.body.mediaId.trim() : null;
    const rawStyle = typeof req.body?.stylePreset === 'string' ? req.body.stylePreset : 'clean';
    const stylePreset: MessageStylePreset = VALID_PRESET_IDS.has(rawStyle)
      ? (rawStyle as MessageStylePreset)
      : 'clean';
    const quantity = typeof req.body?.quantity === 'number' ? req.body.quantity : 1;
    const delayMs = typeof req.body?.delayMs === 'number' ? req.body.delayMs : loadSettings().defaultDelayMs;
    const runAt = typeof req.body?.runAt === 'string' && req.body.runAt.trim() ? req.body.runAt.trim() : null;

    if (sessionId !== 'rotate' && !isValidSessionId(sessionId)) {
      res.status(400).json({ error: 'Select a valid WhatsApp session or Auto-Rotate.' });
      return;
    }
    if (mediaId !== null && (!isValidMediaId(mediaId) || !getSavedMediaBuffer(mediaId))) {
      res.status(400).json({ error: 'Selected saved media was not found.' });
      return;
    }
    if (!message.trim() && !mediaId) {
      res.status(400).json({ error: 'Message text or saved media is required.' });
      return;
    }

    if (runAt) {
      try {
        const schedule = createScheduledJob({
          sessionId,
          rawNumbers,
          messageTemplate: message,
          mediaId,
          stylePreset,
          quantity,
          delayMs,
          runAt,
          source: 'web',
        });
        res.json({ schedule });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to schedule broadcast.' });
      }
      return;
    }

    const settings = loadSettings();
    const recipients = parsePhoneNumbers(rawNumbers, settings.defaultCountryCode);

    try {
      const progress = enqueueDispatch({
        sessionId,
        recipients,
        text: mediaId ? undefined : message,
        caption: mediaId ? message : undefined,
        mediaId,
        stylePreset,
        quantity,
        delayMs,
        source: 'web',
      });
      res.json({ campaign: progress });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to start broadcast.' });
    }
  });

  app.post('/api/dispatch/cancel', (_req, res) => {
    const cancelled = cancelActiveDispatches();
    res.json({ cancelled });
  });

  app.delete('/api/logs', (_req, res) => {
    clearDispatchLogs();
    res.json({ ok: true });
  });

  // Templates CRUD
  app.get('/api/templates', (_req, res) => {
    res.json({ templates: listTemplates() });
  });

  app.post('/api/templates', (req, res) => {
    const id = typeof req.body?.id === 'string' ? req.body.id : undefined;
    const name = typeof req.body?.name === 'string' ? req.body.name : '';
    const content = typeof req.body?.content === 'string' ? req.body.content : '';
    try {
      const template = upsertTemplate({ id, name, content });
      res.json({ template });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to save template.' });
    }
  });

  app.delete('/api/templates/:id', (req, res) => {
    const ok = deleteTemplate(String(req.params.id || ''));
    if (!ok) {
      res.status(404).json({ error: 'Template not found.' });
      return;
    }
    res.json({ ok: true });
  });

  // Schedules CRUD
  app.get('/api/schedules', (_req, res) => {
    res.json({ schedules: listScheduledJobs() });
  });

  app.post('/api/schedules/:id/cancel', (req, res) => {
    const ok = cancelScheduledJob(String(req.params.id || ''));
    if (!ok) {
      res.status(404).json({ error: 'Pending schedule not found.' });
      return;
    }
    res.json({ ok: true });
  });

  app.delete('/api/schedules/:id', (req, res) => {
    const ok = deleteScheduledJob(String(req.params.id || ''));
    if (!ok) {
      res.status(404).json({ error: 'Schedule not found.' });
      return;
    }
    res.json({ ok: true });
  });

  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexHtml = path.resolve(distDir, 'index.html');
      if (fs.existsSync(indexHtml)) {
        res.sendFile(indexHtml);
      } else {
        res.status(404).send('Build output not found.');
      }
    });
  }

  initWhatsAppBot();
  await initWhatsAppManager();
  initScheduler();
  void initTelegramBot();

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`TeleWhats Relay server listening on http://0.0.0.0:${PORT}`);
  });
}

void bootstrap();
