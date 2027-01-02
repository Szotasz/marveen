import { existsSync, unlinkSync, copyFileSync, writeFileSync } from 'node:fs'
import { join, extname } from 'node:path'
import {
  PROJECT_ROOT, MAIN_AGENT_ID, CHANNEL_PROVIDER,
  currentBotName, currentBrandName, currentOwnerName,
  KANBAN_LABEL_COLORS,
} from '../../config.js'
import { getEffectiveSettingValue } from '../../settings-store.js'
import { readMarveenTelegramConfig, readMarveenDiscordConfig, readMarveenSlackConfig, readMarveenGooglechatConfig, readMarveenTeamsConfig, sendMarveenAvatarChange } from '../telegram.js'
import { hardRestartMarveenChannels } from '../channel-monitor.js'
import { mainChannelUnconfigured } from '../main-channel-configured.js'
import { mainGromzoReach } from '../main-gromzo-reach.js'
import { gateManualRestart, MANUAL_RESTART_FORCE_HINT, wantsForceRestart } from '../manual-restart-gate.js'
import { scheduleMainRestartWake, wantsMainRestartWake } from '../restart-wake.js'
import { readFileOr } from '../agent-config.js'
import { nicknameFor } from '../team-nicknames.js'
import { parseMultipart } from '../multipart.js'
import { readBody, json, serveFile } from '../http-helpers.js'
import { serveContainedFile } from '../safe-file.js'
import { MAIN_CHANNELS_SESSION } from '../main-agent.js'
import { readActiveModelFromProjectDir, readContextTokensFromProjectDir } from '../active-model.js'
import { readAutoRestartConfig } from '../auto-restart-store.js'
import { readContextGuardConfig } from '../context-guard-store.js'
import { configDirFor } from '../main-transcript-root.js'
import type { RouteContext } from './types.js'
import { logger } from '../../logger.js'
import { reportNonColourSetting } from '../../css-color.js'

// A colour setting as served to the dashboard; one that is not a CSS colour
// is logged (once per value) -- the dashboard shows its default for it.
function colourSetting(key: string): unknown {
  return reportNonColourSetting(key, getEffectiveSettingValue(key), (ctx, msg) => logger.warn(ctx, msg))
}

function getActiveMarveenModel(): string {
  // configDirFor, not the host default: when the channels session runs on its
  // own CLAUDE_CONFIG_DIR, the default root holds a pre-migration transcript
  // that still parses, so the card would show a model the session stopped
  // using. Display, not a decision -- but a wrong number here is what makes
  // someone trust the wrong root elsewhere.
  return readActiveModelFromProjectDir(PROJECT_ROOT, undefined, configDirFor(MAIN_AGENT_ID)) ?? 'unknown'
}

// Pure identity-core of the /api/marveen payload: the brand-relevant fields the
// dashboard chrome + agent routing depend on. Extracted so the mapping (display
// name -> name, product brand -> brandName, canonical id -> agentId) is provable
// for any non-default identity, independent of the route's file I/O.
export interface MarveenIdentityCore {
  name: string
  brandName: string
  agentId: string
  autoRestartId: string
  role: 'main'
}
export function buildMarveenIdentityCore(
  botName: string,
  brandName: string,
  mainAgentId: string,
): MarveenIdentityCore {
  return {
    name: botName,
    brandName,
    agentId: mainAgentId,
    autoRestartId: mainAgentId,
    role: 'main',
  }
}

// CORPAVATAR1024 (owner decision 2026-10-18): no other website may embed the bot's or the
// owner's portrait. The bot's stays public (auth-gate exempts that GET); the owner's needs a
// login since AVATARSROUTE1203. The dashboard and the Bridge webview load them by a relative
// URL, from the dashboard's own origin, which same-origin allows; another site's <img> is
// refused by the browser.
const AVATAR_CORP = 'same-origin'

export async function tryHandleMarveen(ctx: RouteContext, webDir: string): Promise<boolean> {
  const { req, res, path, method } = ctx

  if (path === '/api/marveen' && method === 'GET') {
    const claudeMd = readFileOr(join(PROJECT_ROOT, 'CLAUDE.md'), '')
    const soulMd = readFileOr(join(PROJECT_ROOT, 'SOUL.md'), '')
    const mcpJson = readFileOr(join(PROJECT_ROOT, '.mcp.json'), '')
    const soulSection = claudeMd.match(/## Személyiség\n\n([\s\S]*?)(?=\n## )/)?.[1]?.trim()
      || claudeMd.match(/## Szemelyiseg\n\n([\s\S]*?)(?=\n## )/)?.[1]?.trim()
      || ''
    const firstLine = claudeMd.match(/^Te .+$/m)?.[0]?.trim() || ''
    const descFromPersonality = soulSection.split('\n').filter(l => l.trim()).slice(0, 2).join(' ').slice(0, 200)
    const description = firstLine || descFromPersonality || `${currentOwnerName()} AI asszisztense`
    const tg = readMarveenTelegramConfig()
    const dc = readMarveenDiscordConfig()
    const sl = readMarveenSlackConfig()
    const gc = readMarveenGooglechatConfig()
    const tc = readMarveenTeamsConfig()
    const unconfiguredProvider = mainChannelUnconfigured(CHANNEL_PROVIDER) ? CHANNEL_PROVIDER : null
    // Brand-relevant identity core. `name` = main agent display name (BOT_NAME),
    // `brandName` = product brand for the dashboard chrome (defaults to BOT_NAME;
    // the client falls back to its own HTML default "Marveen" if absent on a
    // legacy backend), `agentId` = canonical MAIN_AGENT_ID so the dashboard can
    // hit /api/agents/<id>/skills for the main agent.
    const idCore = buildMarveenIdentityCore(currentBotName(), currentBrandName(), MAIN_AGENT_ID)
    json(res, {
      ...idCore,
      // Configured owner display name (OWNER_NAME). The dashboard chat view uses
      // this to pin/label the owner's own message thread instead of a hardcoded
      // literal, so a renamed install recognizes its real owner.
      ownerName: currentOwnerName(),
      // Character nickname (store/team-nicknames.json), same field as on /api/agents.
      nickname: nicknameFor(currentBotName()),
      description,
      model: getActiveMarveenModel(),
      tmuxSession: MAIN_CHANNELS_SESSION,
      running: true,
      // Auto-restart applies to the main channels session too; key it by the
      // orchestrator id (autoRestartId, part of idCore) so the UI PUTs to the
      // right store entry.
      autoRestart: readAutoRestartConfig(MAIN_AGENT_ID),
      // #3750: same field and reader as on /api/agents/<name>. Without it the Idle flush box of the main agent's
      // settings showed the defaults, and Save wrote them over the stored values.
      contextGuard: readContextGuardConfig(MAIN_AGENT_ID),
      contextTokens: readContextTokensFromProjectDir(PROJECT_ROOT, configDirFor(MAIN_AGENT_ID)),
      hasTelegram: tg.hasTelegram,
      hasDiscord: dc.hasDiscord,
      hasSlack: sl.hasSlack,
      hasGooglechat: gc.hasGooglechat,
      hasTeams: tc.hasTeams,
      telegramBotUsername: tg.botUsername,
      personality: soulSection,
      claudeMd,
      soulMd,
      mcpJson,
      readonly: true,
      // Dashboard kliens defaultja a provider-dropdown-hoz: a backend
      // CHANNEL_PROVIDER env-jébe pinneljük, hogy a UI ne hardcode-olt
      // 'telegram'-mal induljon.
      channelProvider: CHANNEL_PROVIDER,
      // CHANNELUNCONF1110: the provider whose token is missing (the session then runs without its channel), or null.
      // The launch rule itself (main-channel-configured.ts), so the banner goes the moment a token is saved.
      mainChannelUnconfigured: unconfiguredProvider,
      // GINSTALLNAME1229: without that token the main agent may still be on Gromzo ('ok' | 'down' | 'off'); null when
      // the token is there, so every other install makes no mxd or tmux call for it.
      mainGromzo: unconfiguredProvider ? await mainGromzoReach() : null,
      // Resolved through the settings overrides layer so the UI hot-reloads.
      kanbanAging: {
        warnH: getEffectiveSettingValue('KANBAN_AGING_WARN_H'),
        cautionH: getEffectiveSettingValue('KANBAN_AGING_CAUTION_H'),
        criticalH: getEffectiveSettingValue('KANBAN_AGING_CRITICAL_H'),
        warnColor: colourSetting('KANBAN_AGING_WARN_COLOR'),
        cautionColor: colourSetting('KANBAN_AGING_CAUTION_COLOR'),
        criticalColor: colourSetting('KANBAN_AGING_CRITICAL_COLOR'),
      },
      // Resolved through the settings overrides layer (override > .env >
      // registry default) instead of the boot-time config.ts constants, so a
      // value saved on the Settings page takes effect immediately -- no
      // process restart needed for these 9 keys.
      kanbanWip: {
        limits: {
          planned: getEffectiveSettingValue('KANBAN_WIP_PLANNED'),
          in_progress: getEffectiveSettingValue('KANBAN_WIP_IN_PROGRESS'),
          testing: getEffectiveSettingValue('KANBAN_WIP_TESTING'),
          waiting: getEffectiveSettingValue('KANBAN_WIP_WAITING'),
          done: getEffectiveSettingValue('KANBAN_WIP_DONE'),
        },
        warnPct: getEffectiveSettingValue('KANBAN_WIP_WARN_PCT'),
        okColor: colourSetting('KANBAN_WIP_OK_COLOR'),
        warnColor: colourSetting('KANBAN_WIP_WARN_COLOR'),
        fullColor: colourSetting('KANBAN_WIP_FULL_COLOR'),
        overColor: colourSetting('KANBAN_WIP_OVER_COLOR'),
      },
      kanbanSwimlanes: {
        defaultGroup: getEffectiveSettingValue('KANBAN_SWIMLANE_DEFAULT_GROUP'),
        separatorColor: colourSetting('KANBAN_SWIMLANE_SEPARATOR_COLOR') || null,
      },
      kanbanLabels: {
        colors: KANBAN_LABEL_COLORS,
      },
    })
    return true
  }

  // Intentionally read-only: Marveen's CLAUDE.md / SOUL.md / .mcp.json must be
  // edited from the filesystem or via a Telegram request to Marveen herself,
  // not through the dashboard. A leaked dashboard token would otherwise allow
  // remote identity rewrite of the live agent.
  if (path === '/api/marveen' && method === 'PUT') {
    json(res, { ok: true, readonly: true })
    return true
  }

  if (path === '/api/marveen/restart' && method === 'POST') {
    // A kezi restart nem vagja el a futo turnt. Beragadt fo-agensnel csak explicit {"force": true} atlepi a kaput.
    const restartBody = await readBody(req)
    const force = wantsForceRestart(restartBody)
    if (force) logger.warn({ route: '/api/marveen/restart' }, 'manual main restart forced past the pane gate')
    if (!force) {
      const gate = await gateManualRestart(MAIN_CHANNELS_SESSION)
      if (!gate.allow) { json(res, { error: 'restart-blocked', reason: gate.reason, hint: MANUAL_RESTART_FORCE_HINT }, 409); return true }
    }
    const result = await hardRestartMarveenChannels()
    if (!result.ok) { json(res, { error: result.error || 'Restart failed' }, 500); return true }
    // MAINRESTARTWAKE1115: the fresh session gets no prompt from anyone, so a restart that took
    // owes it one wake ({"wake": false} switches it off). Only here, after ok: a refused or failed
    // restart left the old session as it was. See restart-wake.ts.
    if (wantsMainRestartWake(restartBody)) scheduleMainRestartWake(MAIN_AGENT_ID, MAIN_CHANNELS_SESSION, join(PROJECT_ROOT, 'HANDOFF.md'))
    json(res, { ok: true })
    return true
  }

  if (path === '/api/marveen/avatar' && method === 'GET') {
    res.setHeader('Cross-Origin-Resource-Policy', AVATAR_CORP)
    // Avatars are ~1MB each and rarely change: let browsers reuse them for an
    // hour without a round-trip (an avatar swapped in another session shows up
    // after at most 1h, then ETag revalidation; the swapping session itself
    // busts via the frontend avatar epoch).
    for (const ext of ['.png', '.jpg', '.jpeg', '.webp']) {
      const p = join(PROJECT_ROOT, 'store', `marveen-avatar${ext}`)
      // AVATARSROUTE1203: a public route, so only a real image file under store/ goes out (no symlink, no hard link)
      if (existsSync(p)) { serveContainedFile(req, res, join(PROJECT_ROOT, 'store'), p, 'image', { cacheSeconds: 3600 }); return true }
    }
    const fallback = join(webDir, 'avatars', '01_robot.png')
    if (existsSync(fallback)) { serveContainedFile(req, res, join(webDir, 'avatars'), fallback, 'image', { cacheSeconds: 3600 }); return true }
    res.writeHead(404); res.end()
    return true
  }

  // The owner's own portrait, for the kanban lanes and the owner strip.
  // Read-only on purpose: there is no upload route, the picture is put in place
  // on disk (store/owner-avatar.{png,jpg,jpeg,webp}), the same way an agent
  // avatar is. No gallery fallback either: a generic robot standing in for the
  // owner would be worse than the initial the board already draws, and the
  // frontend falls back to that initial on a 404. no-cache (revalidate) rather
  // than a max-age, because nothing busts the URL when the file is replaced.
  if (path === '/api/marveen/owner-avatar' && method === 'GET') {
    res.setHeader('Cross-Origin-Resource-Policy', AVATAR_CORP)
    for (const ext of ['.png', '.jpg', '.jpeg', '.webp']) {
      const p = join(PROJECT_ROOT, 'store', `owner-avatar${ext}`)
      if (existsSync(p)) { serveContainedFile(req, res, join(PROJECT_ROOT, 'store'), p, 'image'); return true }
    }
    res.writeHead(404); res.end()
    return true
  }

  if (path === '/api/marveen/avatar' && method === 'POST') {
    const body = await readBody(req)
    const contentType = req.headers['content-type'] || ''

    for (const ext of ['.png', '.jpg', '.jpeg', '.webp']) {
      const p = join(PROJECT_ROOT, 'store', `marveen-avatar${ext}`)
      if (existsSync(p)) unlinkSync(p)
    }

    if (contentType.includes('application/json')) {
      const { galleryAvatar } = JSON.parse(body.toString()) as { galleryAvatar: string }
      if (!galleryAvatar) { json(res, { error: 'No avatar specified' }, 400); return true }
      if (galleryAvatar.includes('..') || galleryAvatar.includes('/') || galleryAvatar.includes('\\')) {
        json(res, { error: 'Invalid avatar name' }, 400)
        return true
      }
      const srcPath = join(webDir, 'avatars', galleryAvatar)
      if (!existsSync(srcPath)) { json(res, { error: 'Avatar not found' }, 404); return true }
      const destPath = join(PROJECT_ROOT, 'store', `marveen-avatar${extname(galleryAvatar) || '.png'}`)
      copyFileSync(srcPath, destPath)
      sendMarveenAvatarChange(destPath).catch(() => {})
    } else {
      const { file } = parseMultipart(body, contentType)
      if (!file) { json(res, { error: 'No file uploaded' }, 400); return true }
      const destPath = join(PROJECT_ROOT, 'store', `marveen-avatar${extname(file.name) || '.png'}`)
      writeFileSync(destPath, file.data)
      sendMarveenAvatarChange(destPath).catch(() => {})
    }
    json(res, { ok: true })
    return true
  }

  return false
}
