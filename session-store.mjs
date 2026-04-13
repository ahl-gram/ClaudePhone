import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const STATE_DIR = join(process.env.HOME, '.claude-phone');
const STATE_FILE = join(STATE_DIR, 'state.json');

const DEFAULT_SESSION = {
  sessionId: null,
  cwd: '/Users/ahl/CodeProjects',
  safeMode: true,
};

function load() {
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf-8'));
  } catch {
    return {};
  }
}

function save(state) {
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

export function getSession(chatId) {
  const state = load();
  return { ...DEFAULT_SESSION, ...state[String(chatId)] };
}

export function updateSession(chatId, updates) {
  const state = load();
  const key = String(chatId);
  state[key] = { ...getSession(chatId), ...updates };
  save(state);
}

export function clearSession(chatId) {
  const state = load();
  delete state[String(chatId)];
  save(state);
}
