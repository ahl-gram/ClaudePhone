#!/usr/bin/env node

import 'dotenv/config';
import TelegramBot from 'node-telegram-bot-api';
import { queryClaudeCode } from './claude-bridge.mjs';
import { getSession, updateSession, clearSession } from './session-store.mjs';

const { TELEGRAM_BOT_TOKEN, TELEGRAM_USER_ID } = process.env;

if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_USER_ID) {
  console.error('Missing TELEGRAM_BOT_TOKEN or TELEGRAM_USER_ID in .env');
  process.exit(1);
}

const AUTH_USER_ID = parseInt(TELEGRAM_USER_ID);
const bot = new TelegramBot(TELEGRAM_BOT_TOKEN, { polling: true });
const inflight = new Set();
let shuttingDown = false;

console.log('ClaudePhone started');
console.log(`Authorized user: ${AUTH_USER_ID}`);
bot.sendMessage(AUTH_USER_ID, 'ClaudePhone is online.').catch(() => {});

function isAuthorized(msg) {
  return !shuttingDown && msg.from.id === AUTH_USER_ID;
}

// --- Commands ---

bot.onText(/\/start$/, (msg) => {
  if (!isAuthorized(msg)) return;
  bot.sendMessage(
    msg.chat.id,
    `ClaudePhone — Claude Code from your pocket.

Send any message and it goes straight to Claude Code on your Mac.

/cd <path> — change working directory
/cwd — show current directory
/mode — toggle safe/full mode
/clear — start fresh session
/status — show current settings
/help — this message`,
  );
});

bot.onText(/\/help$/, (msg) => {
  if (!isAuthorized(msg)) return;
  bot.sendMessage(
    msg.chat.id,
    `Commands:
/cd <path> — change working directory
/cwd — show current directory
/mode — toggle safe/full mode
/clear — start fresh session
/status — show current settings`,
  );
});

bot.onText(/\/cd (.+)/, (msg, match) => {
  if (!isAuthorized(msg)) return;
  const newCwd = match[1].replace(/^~/, process.env.HOME);
  updateSession(msg.chat.id, { cwd: newCwd, sessionId: null });
  bot.sendMessage(
    msg.chat.id,
    `Working directory: ${newCwd}\nSession cleared for new context.`,
  );
});

bot.onText(/\/cwd$/, (msg) => {
  if (!isAuthorized(msg)) return;
  const session = getSession(msg.chat.id);
  bot.sendMessage(msg.chat.id, `Working directory: ${session.cwd}`);
});

bot.onText(/\/mode$/, (msg) => {
  if (!isAuthorized(msg)) return;
  const session = getSession(msg.chat.id);
  const newMode = !session.safeMode;
  updateSession(msg.chat.id, { safeMode: newMode });
  bot.sendMessage(
    msg.chat.id,
    `Mode: ${newMode ? 'SAFE (read-only)' : 'FULL (all tools)'}`,
  );
});

bot.onText(/\/clear$/, (msg) => {
  if (!isAuthorized(msg)) return;
  const cwd = getSession(msg.chat.id).cwd;
  clearSession(msg.chat.id);
  updateSession(msg.chat.id, { cwd });
  bot.sendMessage(msg.chat.id, 'Session cleared. Working directory preserved.');
});

bot.onText(/\/status$/, (msg) => {
  if (!isAuthorized(msg)) return;
  const s = getSession(msg.chat.id);
  bot.sendMessage(
    msg.chat.id,
    `Directory: ${s.cwd}\nMode: ${s.safeMode ? 'SAFE' : 'FULL'}\nSession: ${s.sessionId ? s.sessionId.slice(0, 8) + '...' : 'none'}`,
  );
});

// --- Message handler ---

const BOT_COMMANDS = new Set(['start', 'help', 'cd', 'cwd', 'mode', 'clear', 'status']);

bot.on('message', async (msg) => {
  if (!isAuthorized(msg)) return;
  if (!msg.text) return;

  // Skip our own bot commands, but pass other slash commands through to Claude Code
  if (msg.text.startsWith('/')) {
    const cmd = msg.text.slice(1).split(/[\s@]/)[0].toLowerCase();
    if (BOT_COMMANDS.has(cmd)) return;
  }

  const chatId = msg.chat.id;

  if (inflight.has(chatId)) {
    bot.sendMessage(chatId, 'Still working on your last request...').catch(() => {});
    return;
  }

  inflight.add(chatId);
  const session = getSession(chatId);

  // Placeholder message we'll edit with streaming updates
  const modeTag = session.safeMode ? '[SAFE]' : '[FULL]';
  let placeholder;
  try {
    placeholder = await bot.sendMessage(chatId, `${modeTag} ...`);
  } catch {
    inflight.delete(chatId);
    return;
  }

  // Typing indicator refreshed every 4s
  let typingActive = true;
  const typingInterval = setInterval(() => {
    if (typingActive) bot.sendChatAction(chatId, 'typing').catch(() => {});
  }, 4000);
  bot.sendChatAction(chatId, 'typing').catch(() => {});

  let accumulated = '';
  let lastEditedText = '';
  let lastEditTime = 0;
  const THROTTLE_MS = 2000;
  let newSessionId = session.sessionId;
  let cost = 0;

  try {
    const { events } = queryClaudeCode(msg.text, {
      cwd: session.cwd,
      sessionId: session.sessionId,
      safeMode: session.safeMode,
    });

    for await (const event of events) {
      switch (event.type) {
        case 'init':
          newSessionId = event.sessionId;
          break;

        case 'text':
          if (accumulated) accumulated += '\n\n';
          accumulated += event.text;
          await throttledEdit(chatId, placeholder.message_id, accumulated);
          break;

        case 'tool_use': {
          const status = `${accumulated}\n\n[${event.name}...]`.trim();
          await throttledEdit(chatId, placeholder.message_id, status);
          break;
        }

        case 'result':
          newSessionId = event.sessionId || newSessionId;
          cost = event.cost;
          // Use result text only if we didn't accumulate anything
          if (!accumulated && event.text) accumulated = event.text;
          break;

        case 'error':
          if (event.text) accumulated += `\n\nError: ${event.text}`;
          newSessionId = event.sessionId || newSessionId;
          break;
      }
    }

    const finalText = accumulated || 'No response from Claude Code.';
    await sendFinalResponse(chatId, placeholder.message_id, finalText, cost);
    updateSession(chatId, { sessionId: newSessionId });
  } catch (err) {
    const errorMsg = `Error: ${err.message}`;

    // If we had a session and it failed, clear it so next message starts fresh
    if (session.sessionId) {
      updateSession(chatId, { sessionId: null });
    }

    await editMessage(chatId, placeholder.message_id, errorMsg);
  } finally {
    typingActive = false;
    clearInterval(typingInterval);
    inflight.delete(chatId);
  }

  // Throttled edit helper (closure over shared state)
  async function throttledEdit(cid, msgId, text) {
    const now = Date.now();
    if (now - lastEditTime >= THROTTLE_MS && text !== lastEditedText) {
      const display = truncateForTelegram(text);
      await editMessage(cid, msgId, display);
      lastEditTime = now;
      lastEditedText = text;
    }
  }
});

// --- Helpers ---

function truncateForTelegram(text) {
  if (text.length <= 4000) return text;
  return '...' + text.slice(-3900);
}

function splitMessage(text, maxLen = 4096) {
  if (text.length <= maxLen) return [text];
  const chunks = [];
  let remaining = text;
  while (remaining.length > maxLen) {
    let idx = remaining.lastIndexOf('\n\n', maxLen);
    if (idx < maxLen * 0.3) idx = remaining.lastIndexOf('\n', maxLen);
    if (idx < maxLen * 0.3) idx = maxLen;
    chunks.push(remaining.slice(0, idx));
    remaining = remaining.slice(idx).replace(/^\n+/, '');
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

async function editMessage(chatId, msgId, text) {
  try {
    await bot.editMessageText(text, { chat_id: chatId, message_id: msgId });
  } catch {
    // Edit can fail if text is unchanged or message is too old
  }
}

async function sendFinalResponse(chatId, placeholderMsgId, text, cost) {
  const footer = cost > 0 ? `\n\n[$${cost.toFixed(4)}]` : '';
  const fullText = text + footer;
  const chunks = splitMessage(fullText);

  await editMessage(chatId, placeholderMsgId, chunks[0]);

  for (let i = 1; i < chunks.length; i++) {
    await bot.sendMessage(chatId, chunks[i]).catch(() => {});
  }
}

// --- Graceful shutdown ---

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n${signal} received, shutting down...`);

  if (inflight.size > 0) {
    console.log(`Waiting for ${inflight.size} in-flight request(s)...`);
    const deadline = Date.now() + 60_000;
    while (inflight.size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  bot.sendMessage(AUTH_USER_ID, 'ClaudePhone going offline.').catch(() => {});
  await bot.stopPolling();
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
