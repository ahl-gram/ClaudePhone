# ClaudePhone

A Telegram bot that bridges your phone to [Claude Code](https://claude.ai/claude-code) running on your Mac. Send prompts from Telegram, get streaming responses back — Claude Code in your pocket.

## Setup

1. Create a Telegram bot via [@BotFather](https://t.me/BotFather) and get your bot token
2. Get your Telegram user ID (e.g. via [@userinfobot](https://t.me/userinfobot))
3. Copy `.env.example` to `.env` and fill in both values:
   ```
   TELEGRAM_BOT_TOKEN=<your-bot-token>
   TELEGRAM_USER_ID=<your-user-id>
   ```
4. Install dependencies and run:
   ```bash
   npm install
   node bot.mjs
   ```

Requires Node.js 18+ and the `claude` CLI installed and authenticated.

## Commands

| Command | Description |
|---------|-------------|
| `/start` | Welcome message |
| `/help` | Command reference |
| `/cd <path>` | Change Claude Code's working directory |
| `/cwd` | Show current working directory |
| `/mode` | Toggle between safe (read-only) and full (all tools) modes |
| `/clear` | Clear session, keep directory |
| `/status` | Show current mode, directory, and session info |

Any other message is sent as a prompt to Claude Code.

## How It Works

```
Telegram → bot.mjs → claude-bridge.mjs → claude CLI (subprocess)
                                        ← streaming JSON events
         ← throttled message edits ←
```

- **Streaming**: Responses stream back in real time via message edits (throttled to every 2s to respect Telegram rate limits)
- **Sessions**: Session IDs are persisted to `~/.claude-phone/state.json`, so conversations resume across bot restarts
- **Safe mode (default)**: Restricts Claude Code to read-only tools (`Read`, `Glob`, `Grep`, `WebSearch`, `WebFetch`) — useful when you want to query your codebase without risking changes from your phone. Toggle to full mode with `/mode`
- **Authorization**: Only the configured `TELEGRAM_USER_ID` can interact with the bot
- **Timeouts**: 5-minute hard limit on Claude Code operations

## Project Structure

```
bot.mjs              Main Telegram bot — commands, message routing, streaming UX
claude-bridge.mjs    Spawns claude CLI, parses streaming JSON, yields events
session-store.mjs    Per-chat state persistence (~/.claude-phone/state.json)
```

## Keeping It Running

Your Mac must be awake and online. To prevent sleep, enable **"Prevent automatic sleeping when the display is off"** in System Settings > Energy, or run `caffeinate -s`.

### launchd (recommended)

Copy the plist to your LaunchAgents directory:

```bash
cp com.claudephone.plist ~/Library/LaunchAgents/
```

Edit the plist to match your system paths (node, project directory, claude binary), then:

```bash
launchctl load ~/Library/LaunchAgents/com.claudephone.plist    # start
launchctl unload ~/Library/LaunchAgents/com.claudephone.plist  # stop
tail -f ~/.claude-phone/logs/out.log                           # view logs
```

The bot will auto-start on login and restart if it crashes.

### pm2 (alternative)

```bash
npm install -g pm2
pm2 start bot.mjs --name claude-phone
pm2 save && pm2 startup
```
