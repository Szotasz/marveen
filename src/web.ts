import http from 'node:http'
import { existsSync, mkdirSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { runLsof } from './lsof.js'
import { readPortHolder, selectReclaimVictims } from './port-reclaim.js'
import { PROJECT_ROOT, WEB_HOST, WEB_PUBLIC_PORT, DASHBOARD_PUBLIC_URL, DASHBOARD_ALLOWED_ORIGINS, MAIN_AGENT_ID, STORE_DIR } from './config.js'
import { watchEgressAllowlistBaseline, queueAllowlistReport } from './web/egress-allowlist-baseline.js'
import { loadOrCreateDashboardToken } from './web/dashboard-auth.js'
import { gateRequest, requiresAuth, type AuthResult } from './web/auth-gate.js'
import { isPublicRequest, issueSetupCode, markPublicRequest, publicListenerPort, SETUP_CODE_TTL_MS } from './web/public-access.js'
import { startLoopbackCompanion } from './web/loopback-companion.js'
import { createAgentTokenResolver } from './web/agent-tokens.js'
import { operatorGateDecision } from './web/operator-gate.js'
import { readOperatorAccess } from './web/operator-access.js'
import { boardGateDecision, readBoardAccess } from './web/board-access.js'
import { tryHandleBoard } from './web/routes/board.js'
import { colleagueGateDecision } from './web/colleague-gate.js'
import { approverGateDecision } from './web/approver-gate.js'
import { lanLockPreAuth, lanLockActiveNow, keepOnlyColleagueCookie, LAN_LOCK_CUT_OFF } from './web/colleague-lan-lock.js'
import { tryHandleColleague } from './web/routes/colleague.js'
import { sweepExpiredColleagueSessions } from './web/colleague-sessions.js'
import { tryHandleOperatorAccess } from './web/routes/operator-access.js'
import { tryHandleSupportAccess } from './web/routes/support-access.js'
import { startSupportReconcile } from './web/support-standby-runtime.js'
import { startRotationBackend, defaultRotationBackendDeps } from './web/claude-rotation-backend.js'
import { withRotationLock } from './web/claude-rotation-lock.js'
import { tryHandleOperator } from './web/routes/operator.js'
import { sweepExpiredSessions } from './web/auth-sessions.js'
import { sweepExpiredDeviceKeys } from './web/auth-device-keys.js'
import { isBlockedCrossOriginWrite, originMatchesServedHost } from './web/csrf-origin.js'
import { json } from './web/http-helpers.js'
import { detectLanIp } from './web/network-info.js'
import { AGENTS_BASE_DIR, listAgentNames, listAllAgentNames } from './web/agent-config.js'
import { forEachAgentIsolated } from './web/agent-seed-loop.js'
import { retireRotationHeartbeatTask } from './web/claude-rotation-heartbeat.js'
import { ensureAgentHooks, ensureProjectRootInClaudeMd, ensureAgentStalenessHook, ensureAgentProvenanceHook, ensureEgressGate, ensureBashEgressDeny, ensureBashEgressParser, ensureMainScopeBashEgressParser, ensureGovernanceGateCommands, ensureTelegramCopyGate, ensureSlackCopyGate, ensureDiscordCopyGate, ensureTeamsCopyGate, ensureGromzoCopyGate, ensureChildClaudeGuard, ensureWebSearchEnvelope, ensureExtraHookEntries, ensureMainScopeExtraHookEntries, extraHooksConfigPath, ensureQuarantineReader, watchEgressAllowlistForReaderRender, ensureDefaultScheduledTasks, agentSettingsPath, ensureAutonomySection, ensureSkillsPathTrapSection, ensureSystemDirectiveAuthSection, ensureAgentIdHeaderSection, ensureMemorySearchLabelSection, ensureMemoryFactChangeSection, ensureFleetAuthSection, ensureEvidenceSection, ensureMcpListChannelSection, ensureMessageCloseSection, ensureApiHelperSection, ensureBackgroundCheckpointSection, ensurePaneAtEscapeSection, ensureSoulSection, ensureMainAgentEffortEnv } from './web/agent-scaffold.js'
import { shouldRegisterHooks, shouldRunBackgroundServices, ALLOW_SECOND_INSTANCE_SERVICES_KEY, pruneStaleHooksFromSettingsFile, pruneUserScopeDuplicateHooksFile } from './web/hook-registration-guard.js'
import { extraHookScriptNames } from './web/extra-hook-entries.js'
import { mainAgentConfigDirIfSeparate, resumeGromzoCodexBridges, resumeTelegramCodexBridges } from './web/agent-process.js'
import { refreshMarveenBotUsername } from './web/telegram.js'
import { startMessageRouter } from './web/message-router.js'
import { countDashboardUsers, createAgentMessage } from './db.js'
import { gromzoLiveFileSink, setGromzoLiveSink, setOwnerChatMissingSink, setOwnerRelayLang, setOwnerRelaySink } from './notify.js'
import { approvalTextLang } from './web/agent-text-lang.js'
import { ownerAlertRelaySink } from './web/owner-alert-relay.js'
import { startUpdateChecker } from './web/update-checker.js'
import { startScheduleRunner, startHeartbeatGapGuard } from './web/schedule-runner.js'
import { startPromiseRunner } from './web/promise-runner.js'
import { startChannelPluginMonitor } from './web/channel-monitor.js'
import { startInboundProber } from './web/inbound-probe.js'
import { startLiveVoiceTokenServer } from './web/voice-token-live.js'
import { startLiveVaultKeyServer } from './web/vault-key-live.js'
import { startLiveGromzoCommands } from './web/gromzo-commands-live.js'
import { startChannelHealthMonitor } from './web/channel-health-monitor.js'
import { startChannelIntakeMonitor } from './web/channel-intake-monitor.js'
import { startQuotaNotice } from './web/quota-notice.js'
import { startTelegramInboundReplay } from './web/telegram-inbound-replay.js'
import { startChannelDropGuard } from './web/channel-drop-guard.js'
import { startTeamsCredentialMonitor } from './web/teams-credential-monitor.js'
import { startStuckInputWatcher } from './web/stuck-input-watcher.js'
import { startMessageSeenSweep } from './web/message-seen-sweep.js'
import { startMidTurnCommandWatcher } from './web/midturn-commands.js'
import { scheduleModelUpgradeNotice } from './web/model-upgrade-notify.js'
import { startInboxNudgeWatcher } from './web/inbox-nudge-watcher.js'
import { startStuckToolCallWatcher } from './web/stuck-tool-call-watcher.js'
import { startReauthHealer } from './web/reauth-healer.js'
import { startAutoRestartRunner } from './web/auto-restart-runner.js'
import { startModelFallbackRunner } from './web/model-fallback-runner.js'
import { startModelLimitWatch } from './web/model-limit-watch.js'
import { startKanbanArchiveRunner } from './web/kanban-archive-runner.js'
import { startContextGuardRunner } from './web/context-guard-runner.js'
import { startContextRestartGateRunner, setMainSweepHook } from './web/context-restart-gate-runner.js'
import { startEventLoopLagMonitor } from './web/event-loop-lag-monitor.js'
import { collectTokenUsage } from './web/token-usage.js'
import { checkAgentBudgets, collectTokenUsageAndCheckBudgets } from './web/agent-budget-alerts.js'
import { logger } from './logger.js'
import { KanbanRoleError, roleRefusalAnswer } from './kanban-roles.js'
import { tryHandleAuth } from './web/routes/auth.js'
import { tryHandleSecurity } from './web/routes/security.js'
import { tryHandleBridgeServicePorts } from './web/routes/bridge-service-ports.js'
import { tryHandleProfiles } from './web/routes/profiles.js'
import { tryHandleMessages } from './web/routes/messages.js'
import { tryHandleCompanion } from './web/routes/companion.js'
import { tryHandleFederation } from './web/routes/federation.js'
import { startFederationPoller } from './web/federation/poller.js'
import { registerBuiltinCommands } from './web/builtin-commands.js'
import { registerTopicCommands } from './web/topic-commands.js'
import { telegramTopicsEnabled } from './web/telegram-topics.js'
import { tryHandleCommands } from './web/routes/commands.js'
import { initCustomCommands } from './web/custom-commands.js'
import { sweepModelHold, armHoldExpiryFromFile } from './web/main-model.js'
import { runPendingWrite } from './web/pending-write.js'
import { tryHandleCustomCommands } from './web/routes/custom-commands.js'
import { startCapabilitySummaryRunner } from './web/federation/capability-runner.js'
import { ensureFederationClaudeMdSection } from './web/federation/onboarding.js'
import { ensureOwnerAlertRuleSection } from './web/owner-alert-rule-section.js'
import { ensureSharedRulesSection } from './web/shared-rules-section.js'
import { tryHandleAgentTerminal } from './web/routes/agent-terminal.js'
import { tryHandleAgentConversation } from './web/routes/agent-conversation.js'
import { tryHandleAgentTaskState } from './web/routes/agent-taskstate.js'
import { sweepOrphanTaskStates } from './web/agent-taskstate.js'
import { tryHandleDailyLog } from './web/routes/daily-log.js'
import { tryHandlePrLedger } from './web/routes/pr-ledger.js'
import { tryHandleOpensourceInventory } from './web/routes/opensource-inventory.js'
import { tryHandleCliInventory } from './web/routes/cli-inventory.js'
import { tryHandleCodexCli } from './web/routes/codex-cli.js'
import { tryHandleHomoglyphs } from './web/routes/homoglyphs.js'
import { tryHandleMemories } from './web/routes/memories.js'
import { tryHandleMigrate } from './web/routes/migrate.js'
import { tryHandleKanban } from './web/routes/kanban.js'
import { trackSlowRequest } from './web/slow-request-log.js'
import { tryHandleKanbanProjects } from './web/routes/kanban-projects.js'
import { tryHandleHeartbeat } from './web/routes/heartbeat.js'
import { tryHandleSchedules } from './web/routes/schedules.js'
import { tryHandleConnectors } from './web/routes/connectors.js'
import { tryHandleSlackAppScopes } from './web/routes/slack-app-scopes.js'
import { tryHandleDocs } from './web/routes/docs.js'
import { tryHandleResearch } from './web/routes/research.js'
import { tryHandleConnectorsHu } from './web/routes/connectors-hu.js'
import { tryHandleAgentPackages } from './web/routes/agent-packages.js'
import { tryHandleAgentsSkills } from './web/routes/agents-skills.js'
import { tryHandleSkills } from './web/routes/skills.js'
import { tryHandleReviewAction } from './web/routes/review-action.js'
import { tryHandleAgents } from './web/routes/agents.js'
import { tryHandleClaudePlans } from './web/routes/claude-plans.js'
import { tryHandleClaudePlansLogin } from './web/routes/claude-plans-login.js'
import { tryHandleMarveen } from './web/routes/marveen.js'
import { tryHandleRecall } from './web/routes/recall.js'
import { tryHandleBackgroundTasks, sweepOrphanedBackgroundTasks } from './web/routes/background-tasks.js'
import { tryHandleOverview } from './web/routes/overview.js'
import { tryHandleUpdates } from './web/routes/updates.js'
import { tryHandleOnboarding } from './web/routes/onboarding.js'
import { tryHandleStatus } from './web/routes/status.js'
import { tryHandleAutonomy } from './web/routes/autonomy.js'
import { tryHandleApprovals, startApprovalTimeoutSweeper, startApprovalReactionSweeper, startApprovalTelegramPoller } from './web/routes/approvals.js'
import { registerAgentCreateConsumer, sweepAgentCreateOnStart } from './web/agent-create-approval.js'
import { registerScheduleChangeConsumer, sweepScheduleChangeOnStart } from './web/schedule-change-approval.js'
import { registerVoiceActionConsumer, sweepVoiceActionOnStart } from './web/voice-action-approval.js'
import { registerSettingChangeConsumer, sweepSettingChangeOnStart } from './web/setting-change-approval.js'
import { registerSkillApproveConsumer, sweepSkillApproveOnStart } from './web/skill-approve-approval.js'
import { registerDriveFolderAllowConsumer, sweepDriveFolderAllowOnStart } from './web/drive-folder-allow-approval.js'
import { registerRoleExceptionConsumer, sweepRoleExceptionOnStart } from './web/role-exception-approval.js'
import { startGromzoDecisionWatch } from './web/agent-create-gromzo.js'
import { tryHandleDesktopLock, sweepExpiredDesktopLock } from './web/routes/desktop-lock.js'
import { tryHandleFleetFreeze } from './web/routes/fleet-freeze.js'
import { initGromzoConsentWatch, tryHandleGromzo } from './web/routes/gromzo.js'
import { tryHandleGromzoRelay } from './web/routes/gromzo-relay.js'
import { tryHandleTelegramRelay } from './web/routes/telegram-relay.js'
import { tryHandleTokenUsage } from './web/routes/token-usage.js'
import { tryHandleCosts, startCostsSyncTask } from './web/routes/costs.js'
import { tryHandleIdeas } from './web/routes/ideas.js'
import { tryHandleNotes } from './web/routes/notes.js'
import { tryHandlePromises } from './web/routes/promises.js'
import { tryHandlePdfRender } from './web/routes/pdf-render.js'
import { tryHandleVideoReview } from './web/routes/video-review.js'
import { tryHandleToolLog } from './web/routes/tool-log.js'
import { tryHandleSpans } from './web/routes/spans.js'
import { tryHandleSkillUsage } from './web/routes/skill-usage.js'
import { tryHandleSettings } from './web/routes/settings.js'
import { tryHandleAuditLog } from './web/routes/audit-log.js'
import { tryHandleFleetQ } from './web/routes/fleet-q.js'
import { tryHandleStatic } from './web/routes/static.js'
import { tryHandleVoice } from './web/routes/voice.js'
import { tryHandleVaultSsh } from './web/routes/vault-ssh.js'
import { tryHandleFleet } from './web/routes/fleet.js'
import { tryHandleVaultSshKeys } from './web/routes/vault-ssh-keys.js'
import { tryHandleVaultWebLogins } from './web/routes/vault-web-logins.js'
import { startAgentBrowserWatchdog } from './web/agent-browser.js'
import { tryHandleCustomProviders } from './web/routes/custom-providers.js'
import type { RouteContext } from './web/routes/types.js'
import { isMalformedBodyError } from './web/malformed-body.js'
import { upgradeBridgeKeyLinesOnStart } from './bridge-listen-limit.js'

const WEB_DIR = join(PROJECT_ROOT, 'web')

function ensureDirs() {
  mkdirSync(AGENTS_BASE_DIR, { recursive: true })
}

export function startWebServer(port = 3420): http.Server {
  // SECURITY: Server binds to 127.0.0.1 (see server.listen below). The allowed
  // browser origins mirror that -- anything else is rejected to prevent CSRF
  // from malicious websites the user may visit while the dashboard is running.
  ensureDirs()

  const DASHBOARD_TOKEN = loadOrCreateDashboardToken()
  // Per-agent tokens (agent-tokens.ts): with no agents/<name>/.dashboard-token
  // on disk (AGENT_TOKENS off, the default) it never matches.
  const resolveAgentToken = createAgentTokenResolver()
  const allowedOrigins = new Set([
    `http://localhost:${port}`,
    `http://127.0.0.1:${port}`,
    ...( WEB_HOST !== 'localhost' && WEB_HOST !== '127.0.0.1' ? [`http://${WEB_HOST}:${port}`] : []),
    ...(DASHBOARD_PUBLIC_URL ? [DASHBOARD_PUBLIC_URL.replace(/\/$/, '')] : []),
    ...DASHBOARD_ALLOWED_ORIGINS.split(',').map((o) => o.trim().replace(/\/$/, '')).filter(Boolean),
  ])

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://localhost:${port}`)
    const path = url.pathname
    const method = req.method || 'GET'
    // Card 12b0f698: every request slower than SLOW_REQUEST_MS leaves one line (method,
    // path without ids, query keys, status, size, time). Before anything can answer.
    trackSlowRequest(res, method, url)

    const origin = req.headers.origin
    // Emit CORS headers for allowlisted origins AND for genuinely same-origin
    // requests reached via a reverse proxy (e.g. Tailscale Serve's ts.net host,
    // where the Origin host matches Host / X-Forwarded-Host). Without this, an
    // iOS Safari preflight for an Authorization-bearing /api/ fetch over the
    // proxy gets a 204 with no Access-Control-* headers and the browser blocks
    // the request -- the page shell loads but no data does. Authorization must be
    // in Allow-Headers or the preflight rejects the Bearer header.
    if (origin && (allowedOrigins.has(origin) ||
        originMatchesServedHost(origin, req.headers.host, req.headers['x-forwarded-host'] as string | undefined))) {
      res.setHeader('Access-Control-Allow-Origin', origin)
      res.setHeader('Vary', 'Origin')
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
    }
    if (method === 'OPTIONS') { res.writeHead(204); res.end(); return }

    // Block state-changing requests from browsers running on foreign origins.
    // Same-origin fetches (Origin absent, allowlisted, or matching the host the
    // server was actually reached on -- e.g. a Tailscale Serve / reverse-proxy
    // hostname) are accepted; a foreign Origin is rejected (the CSRF defence).
    if (isBlockedCrossOriginWrite(method, origin, req.headers.host, req.headers['x-forwarded-host'] as string | undefined, allowedOrigins)) {
      logger.warn({ method, path, origin, host: req.headers.host, xForwardedHost: req.headers['x-forwarded-host'] }, 'CSRF: blocked write from foreign origin')
      res.writeHead(403, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Origin not allowed' }))
      return
    }

    // COLLANLOCK1120 (colleague-lan-lock.ts): while the colleague LAN lock is active, a non-loopback peer on the plain
    // listener is decided here, on the socket's own address, BEFORE authentication: the colleague surface keeps only its
    // own mv_colleague cookie (COLLCOOKIE1121), the browser login routes (owner password, TOTP, setup code, operator key)
    // are refused, and every other request goes on to the gate below with all its cookies dropped, so only a header or
    // query credential can authenticate it.
    const lan = lanLockPreAuth({ req, path, method, publicListener: isPublicRequest(req) }, () => lanLockActiveNow(WEB_HOST))
    if (lan.action === 'deny') {
      res.writeHead(403, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Forbidden from this network', rule: 'colleague-lan-lock', reason: lan.result.status === 403 ? lan.result.reason : undefined }))
      return
    }
    if (lan.action === 'strip-cookies') delete req.headers.cookie
    if (lan.action === 'colleague-cookie-only') keepOnlyColleagueCookie(req.headers)

    // Auth gate: resolve the request's principal once via the extracted gate
    // (bearer -> SSE ?token= -> endpoint-scoped federation token -> mv_session
    // cookie). Bearer stays highest precedence and byte-identical, so every
    // fleet curl call keeps working with users present or absent. requiresAuth()
    // decides whether a missing principal is a 401 (gated /api/* + fleet
    // manifest) or a public probe (auth status/login, avatars).
    // gateRequest (auth-gate.ts) is the old inline gate -- resolveAuth, then the
    // 401 for a gated path with no principal -- plus, for a sub-agent's OWN
    // token only (AGENT_TOKENS), the allowlist scope and the identity binding
    // (403). The shared token passes through it unchanged.
    const auth: AuthResult | null = await gateRequest(req, res, url, path, method, {
      dashboardToken: DASHBOARD_TOKEN,
      resolveAgentToken,
      mainAgentId: MAIN_AGENT_ID,
      publicListener: isPublicRequest(req),
    })
    if (auth === null) return
    // Colleague board login (colleague-gate.ts): a colleague session reaches
    // /api/board, /api/colleague and its own page only. Decided here, for EVERY
    // path (public ones and pages too), before any handler runs.
    const colleagueDenied = colleagueGateDecision(auth, path, method)
    if (colleagueDenied) {
      if (colleagueDenied.status === 302) {
        res.writeHead(302, { Location: colleagueDenied.location, 'Cache-Control': 'no-store' })
        res.end()
        return
      }
      logger.warn({ path, method, colleague: auth.kind === 'colleague' ? auth.colleague : undefined, reason: colleagueDenied.reason }, 'colleague gate: denied')
      res.writeHead(403, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Forbidden for this credential', rule: 'colleague-scope', reason: colleagueDenied.reason }))
      return
    }
    // DELEGAPPROVER1123 (approver-gate.ts): an approver session reaches its sign-in and the approval decision only,
    // decided here for EVERY path, before any handler runs.
    const approverDenied = approverGateDecision(auth, path, method)
    if (approverDenied) {
      logger.warn({ path, method, approver: auth.kind === 'approver' ? auth.user : undefined, reason: approverDenied }, 'approver gate: denied')
      res.writeHead(403, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Forbidden for this credential', rule: 'approver-scope', reason: approverDenied }))
      return
    }
    // DASHOPERATOR1005: an operator-scoped key reaches /api/operator/* only,
    // decided here, before ANY handler (including network-info below) runs.
    if (requiresAuth(path, method)) {
      const operatorDenied = operatorGateDecision(auth, path, () => readOperatorAccess())
      if (operatorDenied) {
        logger.warn({ path, method, device: auth.kind === 'device' ? auth.device : undefined, reason: operatorDenied }, 'operator gate: denied')
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Forbidden for this credential', reason: operatorDenied }))
        return
      }
      // Scoped board (board-access.ts): a sub-agent token listed in
      // store/board-access.json is kept off the whole /api/kanban* family and
      // served by /api/board/* only; /api/board/* is refused to everyone else.
      const boardDenied = boardGateDecision(auth, path, () => readBoardAccess())
      if (boardDenied) {
        logger.warn({ path, method, agent: auth.kind === 'token' ? auth.tokenAgent : undefined, reason: boardDenied }, 'board gate: denied')
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Forbidden for this credential', rule: 'board-scope', reason: boardDenied }))
        return
      }
    }
    const fedPeerForCtx: string | null = auth.kind === 'federation' ? auth.peer : null
    const ctxAuth =
      auth.kind === 'token' ? { kind: 'token' as const, agent: auth.agent, ...(auth.tokenAgent ? { tokenAgent: auth.tokenAgent } : {}) }
      : auth.kind === 'device' ? { kind: 'device' as const, device: auth.device, deviceId: auth.deviceId, scope: auth.scope }
      : auth.kind === 'session' ? { kind: 'session' as const, user: auth.user }
      : auth.kind === 'federation' ? { kind: 'federation' as const, peer: auth.peer }
      : auth.kind === 'setup' ? { kind: 'setup' as const }
      : auth.kind === 'colleague' ? { kind: 'colleague' as const, colleague: auth.colleague, person: auth.person }
      : auth.kind === 'approver' ? { kind: 'approver' as const, user: auth.user }
      : undefined

    // The mobile-login QR needs a URL the phone can actually reach. When the
    // desktop opens the dashboard on localhost, window.location.origin is
    // useless (the phone would hit its OWN localhost), so the client asks the
    // server for its LAN IP and builds the QR from that. Auth is already
    // enforced by the /api/* gate above.
    if (path === '/api/network-info' && method === 'GET') {
      return json(res, { lan_ip: detectLanIp(), port })
    }

    try {
      const routeCtx: RouteContext = { req, res, path, method, url, fedPeer: fedPeerForCtx, auth: ctxAuth }

      if (await tryHandleAuth(routeCtx)) return
      if (await tryHandleOperatorAccess(routeCtx)) return
      if (await tryHandleOperator(routeCtx, WEB_DIR)) return
      if (await tryHandleColleague(routeCtx, WEB_DIR)) return
      if (await tryHandleSupportAccess(routeCtx)) return
      if (await tryHandleSecurity(routeCtx)) return
      if (await tryHandleBridgeServicePorts(routeCtx)) return
      if (await tryHandleProfiles(routeCtx)) return
      if (await tryHandleMessages(routeCtx)) return
      if (await tryHandleCompanion(routeCtx)) return
      if (await tryHandleFederation(routeCtx)) return
      if (await tryHandleDailyLog(routeCtx)) return
      if (await tryHandlePrLedger(routeCtx)) return
      if (await tryHandleOpensourceInventory(routeCtx)) return
      if (await tryHandleCliInventory(routeCtx)) return
      if (await tryHandleCodexCli(routeCtx)) return
      if (await tryHandleHomoglyphs(routeCtx)) return
      if (await tryHandleMemories(routeCtx)) return
      if (await tryHandleMigrate(routeCtx)) return
      if (await tryHandleBoard(routeCtx)) return
      if (await tryHandleKanban(routeCtx)) return
      if (await tryHandleKanbanProjects(routeCtx)) return
      if (await tryHandleHeartbeat(routeCtx)) return
      if (await tryHandleSchedules(routeCtx)) return
      if (await tryHandleConnectorsHu(routeCtx)) return
      if (await tryHandleConnectors(routeCtx)) return
      if (await tryHandleSlackAppScopes(routeCtx)) return
      if (await tryHandleDocs(routeCtx)) return
      if (await tryHandleResearch(routeCtx)) return
      if (await tryHandleAgentPackages(routeCtx)) return
      if (await tryHandleAgentsSkills(routeCtx)) return
      if (await tryHandleReviewAction(routeCtx)) return
      if (await tryHandleSkills(routeCtx)) return
      if (await tryHandleAgentTerminal(routeCtx)) return
      if (await tryHandleAgentConversation(routeCtx)) return
      if (await tryHandleAgentTaskState(routeCtx)) return
      if (await tryHandleAgents(routeCtx, WEB_DIR)) return
      if (await tryHandleClaudePlansLogin(routeCtx)) return
      if (await tryHandleClaudePlans(routeCtx)) return
      if (await tryHandleMarveen(routeCtx, WEB_DIR)) return
      if (await tryHandleBackgroundTasks(routeCtx)) return
      if (await tryHandleRecall(routeCtx)) return
      if (await tryHandleOverview(routeCtx)) return
      if (await tryHandleUpdates(routeCtx)) return
      if (await tryHandleOnboarding(routeCtx)) return
      if (await tryHandleStatus(routeCtx)) return
      if (await tryHandleCommands(routeCtx)) return
      if (await tryHandleCustomCommands(routeCtx)) return
      if (await tryHandleAutonomy(routeCtx)) return
      if (await tryHandleApprovals(routeCtx)) return
      if (await tryHandleDesktopLock(routeCtx)) return
      if (await tryHandleFleetFreeze(routeCtx)) return
      if (await tryHandleGromzo(routeCtx)) return
      if (await tryHandleGromzoRelay(routeCtx)) return
      if (await tryHandleTelegramRelay(routeCtx)) return
      if (await tryHandleTokenUsage(routeCtx)) return
      if (await tryHandleCosts(routeCtx)) return
      if (await tryHandleIdeas(routeCtx)) return
      if (await tryHandleNotes(routeCtx)) return
      if (await tryHandlePromises(routeCtx)) return
      if (await tryHandlePdfRender(routeCtx)) return
      if (await tryHandleVideoReview(routeCtx, WEB_DIR)) return
      if (await tryHandleSpans(routeCtx)) return
      if (await tryHandleToolLog(routeCtx)) return
      if (await tryHandleSkillUsage(routeCtx)) return
      if (await tryHandleSettings(routeCtx)) return
      if (await tryHandleVoice(routeCtx)) return
      if (await tryHandleVaultSshKeys(routeCtx)) return
      if (await tryHandleVaultWebLogins(routeCtx)) return
      if (await tryHandleVaultSsh(routeCtx)) return
      if (await tryHandleCustomProviders(routeCtx)) return
      if (await tryHandleAuditLog(routeCtx)) return
      if (await tryHandleFleetQ(routeCtx)) return
      if (await tryHandleFleet(routeCtx)) return
      if (await tryHandleStatic(routeCtx, WEB_DIR)) return

      res.writeHead(404)
      res.end('Not found')
    } catch (err) {
      // A malformed JSON body is the CALLER's mistake, and until 2026-09-04
      // this handler hid both that fact and its location: it logged `err`
      // alone (no route, no size) and answered 500, so a curl that lost a
      // write to an unescaped newline in `content` looked like a server
      // crash with nothing but a character offset to identify it. Two such
      // writes are in the log from that week -- one daily-log entry and one
      // kanban POST -- and neither caller had any way to notice. Name the
      // route, and answer 400 so `curl -f` and every HTTP-status check see a
      // client error instead of a server one.
      const isBadJson = isMalformedBodyError(err)
      if (isBadJson) {
        logger.warn(
          { method, path, bytes: req.headers['content-length'] ?? '?', reason: (err as Error).message },
          'Hibas JSON torzs -- a keres NEM hajtodott vegre',
        )
        json(res, {
          error: 'Hibas JSON torzs, a keres nem hajtodott vegre. Sortores es idezojel a szoveges mezokben escape-elve kell legyen.',
        }, 400)
        return
      }
      // The role table refused a card write, on whichever route: the caller's to solve, and it is told who may take it.
      if (err instanceof KanbanRoleError) {
        logger.warn({ method, path, reason: err.message }, 'kanban write refused by the role table')
        json(res, roleRefusalAnswer(err, path), 409)
        return
      }
      logger.error({ err, method, path }, 'Web szerver hiba')
      json(res, { error: 'Szerver hiba' }, 500)
    }
  })

  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      // Try to reclaim the port only from THIS install's own dashboard (a predecessor that has not exited yet).
      // Blind `lsof -ti | xargs kill -9` would take down whatever happens to be on the port, and "any same-user
      // node process" took down the live CRM when a dashboard was started on its port (PORTRECLAIM1123).
      logger.warn({ port }, 'Web port foglalt, probalok felszabaditani...')
      try {
        const pidsRaw = (runLsof(['-ti', `:${port}`], 3000) ?? '').trim()
        const pids = pidsRaw.split('\n').map(s => s.trim()).filter(Boolean).map(Number).filter(n => Number.isFinite(n) && n > 0)
        const uid = typeof process.getuid === 'function' ? process.getuid() : null
        const { victims, foreign } = selectReclaimVictims(pids, process.pid, readPortHolder, PROJECT_ROOT, uid)
        for (const { pid, holder } of foreign) {
          // The command line can carry secrets in its arguments: only its first word goes into the log.
          logger.warn({ port, pid, cmd: holder.command.split(/\s+/)[0] ?? '' }, 'Port held by a process that is not this install\'s dashboard -- refusing to stop it')
        }
        for (const pid of victims) {
          try { process.kill(pid, 'SIGTERM') } catch { /* already gone */ }
        }
        if (victims.length) {
          setTimeout(() => {
            for (const pid of victims) {
              try {
                process.kill(pid, 0)
                try { process.kill(pid, 'SIGKILL') } catch { /* gone */ }
              } catch { /* gone */ }
            }
            server.listen(port, WEB_HOST, () => {
              logger.info({ port }, `Web dashboard: re-listen bound after port reclaim`)
            })
          }, 1500)
        } else {
          logger.error({ port }, 'Port foglalt de nem talaltunk felszabadithato node processt -- kilepes')
          process.exit(1)
        }
      } catch (e) {
        logger.error({ err: e }, 'Port-reclaim failed')
      }
    } else {
      logger.error({ err }, 'Web szerver hiba')
    }
  })

  // DOCKERHTTPS1119: the public listener (public-access.ts). Same handler; each of its requests is marked public
  // first, so the gate accepts only browser cookies on it. Only when WEB_PUBLIC_PORT is set (first-boot, with
  // MARVEEN_DOMAIN); the compose file never publishes this port to the host, Caddy reaches it on the compose network.
  const publicPort = publicListenerPort({ WEB_PUBLIC_PORT })
  if (publicPort !== null && publicPort !== port) {
    const publicServer = http.createServer((req, res) => {
      markPublicRequest(req)
      server.emit('request', req, res)
    })
    publicServer.on('error', (err) => logger.error({ err, port: publicPort }, 'public listener error'))
    publicServer.listen(publicPort, WEB_HOST, () => {
      logger.info({ port: publicPort }, 'Web dashboard: public listener (cookies only)')
      // The one-time setup code, while no dashboard login exists: to stdout (the container log), never to the
      // structured log, and only its hash is kept.
      if (countDashboardUsers(true) === 0) {
        const code = issueSetupCode()
        const site = DASHBOARD_PUBLIC_URL || 'your HTTPS address'
        process.stdout.write(
          `\n  Marveen setup code (one use, valid ${SETUP_CODE_TTL_MS / 3600000} hours): ${code}\n` +
          `  Open ${site} and enter it to set the dashboard password. Restart the container for a new code.\n\n`,
        )
      }
    })
  }

  // GROMZOJOEDOCKER1208 A: a WEB_HOST that is one non-loopback address leaves 127.0.0.1 empty, and the Bridge's tunnel
  // (its key opens only 127.0.0.1:<port>) and local tools found nothing. The same handler there too; a loopback or a
  // wildcard WEB_HOST already covers it and gets no second listener. Its failure is logged, it never stops the dashboard.
  // Started once the dashboard itself listens: before it, a name that resolves to 127.0.0.1 would take the main
  // server's port, and a predecessor still holding 127.0.0.1 would leave it empty after the port reclaim.
  server.once('listening', () => { startLoopbackCompanion(server, port, WEB_HOST, logger) })

  server.listen(port, WEB_HOST, () => {
    logger.info({ port }, `Web dashboard: http://localhost:${port}`)
    // COLLANLOCK1120: name what an active colleague LAN lock cuts off, so the owner sees it in the log at once.
    try {
      if (lanLockActiveNow(WEB_HOST)) {
        logger.warn({ webHost: WEB_HOST, cutOffFromNonLoopback: LAN_LOCK_CUT_OFF },
          'colleague LAN lock active: from the LAN the owner cannot sign in to the dashboard (the login is refused and every browser cookie outside the colleague board is ignored); the colleague board and header/query credentials pass; the owner gets in from this machine, through Tailscale Serve, an SSH tunnel or the HTTPS public listener. Machine tokens still cross plain HTTP unencrypted.')
      }
    } catch { /* a startup log line never stops the server */ }
    // Do NOT log the bearer token: launchd/journal/pipe captures of the
    // structured log would otherwise carry a root-equivalent credential.
    // Printing to stderr keeps it out of the pino stream -- but under launchd
    // stderr IS a file (store/dashboard.error.log), so that alone only moved
    // the credential from one capture to another. Measured 2026-09-01: the
    // owner's token sat in the error log AND in a 65 KB gzipped archive of it,
    // re-written on EVERY boot; rotating the token put the fresh one straight
    // back into the same file seconds later.
    // Gate on isTTY so the URL still greets an operator running the dashboard
    // in a terminal, and never reaches a redirected stream. Non-interactive
    // starts print the path instead -- the file is 0600 and already holds it.
    const bootstrapUrl = `http://127.0.0.1:${port}/?token=${DASHBOARD_TOKEN}`
    if (process.stderr.isTTY) {
      process.stderr.write(
        `\nDashboard access URL (paste into browser, token is stored afterward):\n  ${bootstrapUrl}\n\n`
      )
    } else {
      process.stderr.write(
        `\nDashboard: http://127.0.0.1:${port}/ -- access token in store/.dashboard-token (not printed to a redirected stream)\n\n`
      )
    }
  })

  // Self-heal a SILENT listener failure. Under launchd, a `kickstart -k` can
  // race the dying predecessor's lingering socket: the EADDRINUSE reclaim +
  // re-listen path can leave this process ALIVE but not actually listening, with
  // no error (observed 2026-06-27 -- the success log above fired yet nothing was
  // bound, and the background loops started below kept running, so the dashboard
  // was deaf until a manual restart, which bound cleanly). A clean restart binds
  // reliably, so if the listener is not up we exit(1) and let launchd restart us
  // fresh rather than linger un-servable. Runs regardless of WEB_ONLY -- it is
  // about the HTTP listener, not the background services.
  //
  // The grace must comfortably exceed a SLOW-but-valid bind: restarting OVER a
  // wedged predecessor, the EADDRINUSE reclaim retries every ~1500ms until the
  // old socket finally releases -- observed up to ~5 MINUTES (2026-06-27). An
  // 8s grace would exit MID-bind and loop, so wait STARTUP_GRACE first. After
  // that, poll periodically so a mid-life listener drop is caught too, not just
  // a startup failure.
  const STARTUP_GRACE_MS = 7 * 60 * 1000
  const RELISTEN_POLL_MS = 60 * 1000
  setTimeout(() => {
    setInterval(() => {
      if (!server.listening) {
        logger.error({ port }, 'Web server not listening -- exiting(1) for a clean launchd restart')
        process.exit(1)
      }
    }, RELISTEN_POLL_MS).unref()
  }, STARTUP_GRACE_MS).unref()

  // WEB_ONLY=true disables all background services (scheduler, pollers, monitors).
  // Used for staging preview instances that must not conflict with the live fleet
  // (duplicate schedule execution, Telegram 409, tmux manipulation, etc.).
  const webOnly = process.env['WEB_ONLY'] === 'true'
  if (webOnly) {
    logger.info('[staging] WEB_ONLY mode: background services disabled')
  }
  // A second instance (worktree checkout, temp-dir clone) is off as if WEB_ONLY were set, unless it is
  // started with the opt-in (Samu 64702): its schedule runner would fire the live fleet's global tasks.
  // Both switches come from the process environment only (Samu 64709): a .env line sets neither.
  const services = shouldRunBackgroundServices({
    projectRoot: PROJECT_ROOT, webOnly, tmpDir: tmpdir(),
    allowSecondInstance: process.env[ALLOW_SECOND_INSTANCE_SERVICES_KEY] === '1',
  })
  const servicesOff = !services.run
  if (servicesOff && !webOnly) logger.warn({ reason: services.reason }, 'Second instance: background services disabled (start it with ' + ALLOW_SECOND_INSTANCE_SERVICES_KEY + '=1 in the environment to run them)')
  if (services.override) logger.warn({ reason: services.reason }, 'Second instance with ' + ALLOW_SECOND_INSTANCE_SERVICES_KEY + '=1: background services RUN (schedule runner included)')

  // GROMZOBRIDGEWIZARD1107 D1: a pending Gromzo approval comes back after a restart; the server checks it on its own only
  // with the background services on (finishing a switch restarts a live session).
  initGromzoConsentWatch({ watch: !servicesOff })
  if (!servicesOff) resumeGromzoCodexBridges()
  // A running Codex agent with its own Telegram bot gets its bridge back after a dashboard restart.
  if (!servicesOff) resumeTelegramCodexBridges()

  const routerInterval = servicesOff ? undefined : startMessageRouter()
  if (!servicesOff) logger.info('Agent message router started (5s poll)')
  // Card 3ed09d25: an alert whose owner chat cannot be resolved reaches the main
  // agent's inbox (once an hour) instead of vanishing; the log line fires every time.
  if (!servicesOff) setOwnerChatMissingSink((text) => { createAgentMessage('system', MAIN_AGENT_ID, text) })
  // GROMZONOPROVIDER1108: on a gromzo install every owner alert goes to the main agent, which relays it over Gromzo.
  if (!servicesOff) setOwnerRelaySink(ownerAlertRelaySink)
  // SLACKNOTIFYGROMZO1218: the sweep's Gromzo verdict, recorded for scripts/notify.sh (NOTIFY_GROMZO=on).
  if (!servicesOff) setGromzoLiveSink(gromzoLiveFileSink)
  setOwnerRelayLang(() => approvalTextLang())
  // GROMZONOPROVIDER1108: update.sh's provider migration leaves a marker; the owner hears it once, through the main
  // agent (the install now talks through Gromzo). The marker is renamed after the notice, so it is said once.
  if (!servicesOff) {
    const marker = join(STORE_DIR, 'gromzo-provider-migrated.json')
    if (existsSync(marker)) {
      try {
        createAgentMessage('system', MAIN_AGENT_ID, approvalTextLang() === 'en'
          ? '[owner-notice] Tell the owner over Gromzo, in one sentence: Marveen\'s channel is Gromzo from now on (it was a ' +
            'Telegram setting with no token, so the main session kept restarting). To undo: CHANNEL_PROVIDER_PREV in the install settings.'
          : '[owner-notice] Tájékoztasd a tulajdonost a Gromzón, egy mondatban: a Marveen csatornája mostantól a Gromzo ' +
            '(korábban egy Telegram-beállítás volt token nélkül, ezért a fő munkamenet újra és újra elindult). ' +
            'Visszaállítás: CHANNEL_PROVIDER_PREV a telepítés beállításaiban.')
        renameSync(marker, `${marker}.notified`)
      } catch (err) {
        logger.warn({ err }, 'gromzo provider migration notice could not be queued')
      }
    }
  }

  const scheduleInterval = servicesOff ? undefined : startScheduleRunner()
  if (!servicesOff) logger.info('Schedule runner started (60s poll)')
  // Promise log v1: the due/overdue reminder sweep, under the same servicesOff
  // gate as the schedule runner -- a WEB_ONLY staging instance or a second
  // instance queues no reminders.
  const promiseInterval = servicesOff ? undefined : startPromiseRunner()
  if (!servicesOff) logger.info('Promise runner started (60s poll)')
  // HBFABRIC1003 (B): a missing heartbeat digest is reported, whatever its route.
  const heartbeatGapInterval = servicesOff ? undefined : startHeartbeatGapGuard()

  // Pre-start the interactive agent worker (subscription backend) so the first
  // heartbeat / scheduled generation after boot does not pay the cold-boot
  // latency. runViaWorker still lazy-starts + restarts it on demand, so this is
  // a warm-up, not a hard dependency. Skipped on the SDK rollback backend.
  if (!servicesOff && (process.env.MARVEEN_AGENT_BACKEND || 'worker').toLowerCase() !== 'sdk') {
    import('./web/agent-worker.js')
      .then(m => { m.startWorkerSession(); logger.info('Interactive agent worker pre-started') })
      .catch(err => logger.warn({ err }, 'Failed to pre-start agent worker (will lazy-start on first use)'))
  }

  // WORKERBOOT1: nothing watched the worker sessions, so a death left no trace
  // and the cause stayed unknowable. This only notices and logs -- it does not
  // restart (the next request already re-creates the session) and does not try
  // to explain the death; that is what the log is for.
  let workerLivenessInterval: NodeJS.Timeout | undefined
  // The handle is assigned inside an async .then(), so a shutdown that runs
  // BEFORE the dynamic import resolves would clear an undefined and then the
  // import would start an interval nobody owns. A live setInterval keeps the
  // event loop alive, so that is not just a leak: the process would never exit.
  // The other monitors are synchronous calls and cannot hit this.
  let workerLivenessCancelled = false
  if (!servicesOff && (process.env.MARVEEN_AGENT_BACKEND || 'worker').toLowerCase() !== 'sdk') {
    import('./web/worker-liveness.js')
      .then(m => {
        if (workerLivenessCancelled) return
        workerLivenessInterval = m.startWorkerLivenessMonitor()
        logger.info('Worker liveness monitor started (60s poll)')
      })
      .catch(err => logger.warn({ err }, 'Failed to start the worker liveness monitor'))
  }

  const pluginMonitorInterval = servicesOff ? undefined : startChannelPluginMonitor()
  // VOICES2-1204: the live voice token server (asks nobody until a voice provider is configured).
  const voiceTokenServer = servicesOff ? undefined : startLiveVoiceTokenServer()
  // GROMZOVOICEPROVIDER1207 (step 5): the keys the owner sends from the app's verified device, into the vault.
  const vaultKeyServer = servicesOff ? undefined : startLiveVaultKeyServer()
  // GSLASHCMD1222: the owner's slash commands typed in Gromzo.
  const gromzoCommands = servicesOff ? undefined : startLiveGromzoCommands()
  // SUPPORTKULCS1109 (terv-v7 3.8): the support reconcile, shortly after the start and then daily.
  if (!servicesOff) startSupportReconcile()
  // PLANROTATEDEADLOCK1115: the plan rotation runs here, with no agent turn (an exhausted main agent cannot run one).
  const rotationBackend = servicesOff ? undefined : startRotationBackend()
  if (!servicesOff) logger.info('Channel plugin health monitor started (60s poll)')

  // Userbot inbound-probe (gold-standard deafness detector). Safe no-op until
  // the prober session file + allowlist are configured. Wrapped so a failure
  // never crashes server startup.
  if (!servicesOff) {
    try {
      startInboundProber()
    } catch (err) {
      logger.warn({ err }, 'Inbound prober failed to start')
    }
  }

  const channelHealthInterval = servicesOff ? undefined : startChannelHealthMonitor()
  if (!servicesOff) logger.info('Channel MCP health monitor started (60s poll, 45s offset)')

  // The pane-grep above only sees a channel that SAYS it failed. This one asks
  // Telegram whether anyone is still fetching the agent's updates, which is the
  // only signal a silently deaf poller leaves behind.
  const channelIntakeInterval = servicesOff ? undefined : startChannelIntakeMonitor(PROJECT_ROOT)
  if (!servicesOff) logger.info('Channel intake monitor started (5min poll, 100s offset)')
  // A message that reaches a sub-agent's Telegram plugin before Claude Code has registered its channel handler (the
  // first seconds after every restart) is dropped silently; this re-delivers it from the plugin's own inbound log.
  const stopTelegramInboundReplay = servicesOff ? undefined : startTelegramInboundReplay()
  if (!servicesOff) logger.info('Telegram inbound replay started (60s poll, 90s offset)')
  // CHANALLOWGUARD1209: a managed-settings allowlist without the main channel's plugin makes Claude Code drop every
  // inbound message while the bot keeps polling and answering; this says so (alert only).
  const stopChannelDropGuard = servicesOff ? undefined : startChannelDropGuard()
  if (!servicesOff) logger.info('Channel drop guard started (60s poll, 75s offset)')
  const teamsCredentialInterval = servicesOff ? undefined : startTeamsCredentialMonitor()
  if (!servicesOff) logger.info('Teams credential monitor started (daily, 5min offset)')

  // CostOps: reflect the local config's fixed costs into the ledger once at boot + every
  // 10 minutes. Deliberately NOT done inside the GET /api/costs/summary handler -- a read
  // endpoint must not write (was flagged in review); this is the one place that does.
  const costsSyncInterval = servicesOff ? undefined : startCostsSyncTask()
  if (!servicesOff) logger.info('CostOps fixed-cost sync started (10min poll + startup)')

  const stuckInputInterval = servicesOff ? undefined : startStuckInputWatcher()
  if (!servicesOff) logger.info('Stuck-input watcher started (15s poll, 20s offset)')

  const messageSeenInterval = servicesOff ? undefined : startMessageSeenSweep()
  if (!servicesOff) logger.info('Message-seen sweep started (60s poll)')

  const midTurnCommandInterval = servicesOff ? undefined : startMidTurnCommandWatcher()
  if (!servicesOff) logger.info('Mid-turn command watcher started (3s poll)')

  // MODELUPGRADEHINT1216: one owner message, two minutes after the start, about sub-agents on an older Claude model.
  if (!servicesOff) scheduleModelUpgradeNotice()

  const stuckToolCallInterval = servicesOff ? undefined : startStuckToolCallWatcher()
  if (!servicesOff) logger.info('Stuck-tool-call watcher started (30s poll, 35s offset)')

  const inboxNudgeInterval = servicesOff ? undefined : startInboxNudgeWatcher()
  if (!servicesOff) logger.info('Inbox nudge watcher started (20s poll, 55s offset)')

  const reauthHealerInterval = servicesOff ? undefined : startReauthHealer()
  if (!servicesOff && reauthHealerInterval) logger.info('Reauth healer started (3min poll, 90s offset)')

  const autoRestartInterval = servicesOff ? undefined : startAutoRestartRunner()
  if (!servicesOff) logger.info('Auto-restart runner started (60s poll, 40s offset)')

  const modelFallbackInterval = servicesOff ? undefined : startModelFallbackRunner()
  if (!servicesOff) logger.info('Model-fallback runner started (60s poll, 50s offset)')

  const modelLimitInterval = servicesOff ? undefined : startModelLimitWatch()
  if (!servicesOff) logger.info('Model-limit watch started (120s poll, 40s offset)')

  // The kanban archive sweep used to ride along on every listKanbanCards() call (measured on
  // our install), so reading the board wrote to it. It is a scheduled job now -- and it MUST
  // be started here, or KANBAN_ARCHIVE_DONE_DAYS silently stops doing anything. Same caveat as
  // every neighbouring runner on this line: a web-only instance never starts it, so on a
  // web-only deployment the setting is a silent no-op too -- same failure class this comment
  // is about, just inherited from the servicesOff gate rather than reintroduced by this change.
  const kanbanArchiveInterval = servicesOff ? undefined : startKanbanArchiveRunner()
  if (!servicesOff) logger.info('Kanban archive runner started (60min poll, 70s offset)')

  const contextGuardInterval = servicesOff ? undefined : startContextGuardRunner()
  if (!servicesOff) logger.info('Context-guard runner started (5min poll, 4.5min initial delay)')

  if (!servicesOff) {
    startContextRestartGateRunner()
    logger.info('Context-restart gate runner started (per-agent poll, 3min initial delay)')
  }

  // Event-loop-lag monitor: detects a blocked event loop from ANY source (a sync
  // shell-out, a runaway loop, a giant parse) and logs a WARN, so a wedge surfaces in
  // seconds instead of when a human notices the dashboard is unresponsive. Runs on a
  // web-only instance too: the loop it watches is the web server's.
  const eventLoopLag = startEventLoopLagMonitor()
  logger.info(`Event-loop-lag monitor started (${eventLoopLag.sampleMs / 1000}s window, WARN past ${eventLoopLag.warnMs}ms block)`)

  const updateCheckerInterval = servicesOff ? undefined : startUpdateChecker()
  if (!servicesOff) logger.info('Update checker started (15min poll)')

  const federationPollerInterval = servicesOff ? undefined : startFederationPoller()
  if (!servicesOff) logger.info('Federation manifest poller started (10min poll, 25s offset)')

  const capabilityRunnerInterval = servicesOff ? undefined : startCapabilitySummaryRunner()
  if (!servicesOff) logger.info('Capability summary runner started (5min poll, 65s offset; idle while federation is off)')

  // Collect token usage from JSONL transcripts every hour so the run-history
  // token estimates stay fresh without requiring a manual dashboard visit.
  // Sweep timed-out pending approvals every minute
  const approvalTimeoutInterval = startApprovalTimeoutSweeper()
  const approvalReactionInterval = startApprovalReactionSweeper()
  // AGENTCREATEPR2-1119: the agent_create consumer, and the start-up sweep of requests decided while it could not run
  registerAgentCreateConsumer()
  void sweepAgentCreateOnStart().catch((err) => logger.error({ err }, 'agent_create start-up sweep failed'))
  // SCHEDPROPOSAL1126: the same for schedule_change proposals
  registerScheduleChangeConsumer()
  try { sweepScheduleChangeOnStart() } catch (err) { logger.error({ err }, 'schedule_change start-up sweep failed') }
  // BRIDGEPERMITLISTENFIX1207: the Bridge key lines written before the listen limit get it once. Not on a second
  // instance: it shares this user's ~/.ssh, and the live install's own start does the job.
  if (!servicesOff) void upgradeBridgeKeyLinesOnStart()
  // VOICEACTION1204: the same for voice_action proposals
  registerVoiceActionConsumer()
  try { sweepVoiceActionOnStart() } catch (err) { logger.error({ err }, 'voice_action start-up sweep failed') }
  registerSettingChangeConsumer()
  try { sweepSettingChangeOnStart() } catch (err) { logger.error({ err }, 'setting_change start-up sweep failed') }
  // SKILLAPPROVEGZ1221: the same for a quarantined skill approved in Gromzo
  registerSkillApproveConsumer()
  void sweepSkillApproveOnStart().catch((err) => logger.error({ err }, 'skill_approve start-up sweep failed'))
  // DRIVELISTGZ1221: the same for a Drive gate list row approved in Gromzo
  registerDriveFolderAllowConsumer()
  try { sweepDriveFolderAllowOnStart() } catch (err) { logger.error({ err }, 'drive_folder_allow start-up sweep failed') }
  // SZEREPTABLAKOD1226: the same for an exception to the role table approved in Gromzo
  registerRoleExceptionConsumer()
  try { sweepRoleExceptionOnStart() } catch (err) { logger.error({ err }, 'role_exception start-up sweep failed') }
  // AGENTCREATEPR3-1119: the owner's Gromzo answers to agent_create rows, read from mxd every 15 s
  if (!servicesOff) startGromzoDecisionWatch()
  // APPROVALTGBOT1128: the owner's clicks on the Telegram approval bot's agent_create posts, every 10 s while one waits
  if (!servicesOff) startApprovalTelegramPoller()
// Desktop-lock TTL sweeper. Independent of the schedule gate on purpose: an
// abandoned lock must expire (and be reported) even on a day when no
// desktop-driving round happens to be due.
setInterval(() => { try { sweepExpiredDesktopLock() } catch { /* never kill the loop */ } }, 60_000).unref?.()

  // Hourly sweep of expired browser-login sessions (7d idle / 30d absolute).
  // Runs regardless of WEB_ONLY -- it is a cheap indexed delete on the shared DB
  // and keeps auth_sessions from growing unboundedly on any instance.
  const authSessionSweepInterval = setInterval(() => {
    try {
      const swept = sweepExpiredSessions()
      if (swept > 0) logger.info({ swept }, 'Expired auth sessions swept')
      const sweptKeys = sweepExpiredDeviceKeys()
      if (sweptKeys > 0) logger.info({ swept: sweptKeys }, 'Expired device keys swept')
      const sweptColleague = sweepExpiredColleagueSessions()
      if (sweptColleague > 0) logger.info({ swept: sweptColleague }, 'Expired colleague board sessions swept')
    } catch (err) {
      logger.warn({ err }, 'Auth session sweep failed')
    }
  }, 60 * 60 * 1000)

  const tokenCollectInterval = servicesOff ? undefined : setInterval(() => {
    collectTokenUsageAndCheckBudgets(collectTokenUsage, checkAgentBudgets)
      .catch(err => logger.warn({ err }, 'Periodic token usage collection failed'))
  }, 60 * 60 * 1000)
  if (!servicesOff) {
    collectTokenUsageAndCheckBudgets(collectTokenUsage, checkAgentBudgets)
      .catch(err => logger.warn({ err }, 'Startup token usage collection failed'))
    logger.info('Token usage auto-collect started (1h poll + startup)')
  }

  // VAULTLOGIN1112: every sub-agent a vault web login allows keeps its own browser running (a no-op with none).
  if (!servicesOff) startAgentBrowserWatchdog()

  // QUOTANOTICE1126: owner notice at QUOTA_NOTICE_PCT (opt-in), and limit-monitor.sh's owner-alert outbox.
  if (!servicesOff) startQuotaNotice()

  // NOTE: startMcpListChecker() is intentionally NOT called here.
  //
  // Root cause: calling `claude mcp list` at boot time (30s delay) spawns the
  // Telegram plugin for a health check. The plugin claims the bot-token poller
  // slot, which 409-kills the live session-bridge process that already holds
  // the same token. On every deploy this caused the Telegram channel to go
  // offline within 33s of startup (3/3 observed deploys, 2026-06-04).
  //
  // The Connectors page already has a manual "Refresh" button that calls
  // refreshMcpListCache() on demand. The cache starts empty; users see their
  // connectors after the first manual refresh.
  //
  // Related: PR #269 fixed a DIFFERENT 409 source (runtime poller-flapping /
  // channel-coordinator 409 cooldown hysteresis). That fix and this one are
  // complementary -- both 409 vectors must be addressed.

  // Warm the Marveen bot username cache so /api/marveen returns @username on
  // the first dashboard load. Re-fetched lazily otherwise.
  refreshMarveenBotUsername().catch(() => {})

  // Reconcile the federation onboarding block in the main agent's CLAUDE.md
  // EARLY (before the channels session may read the file) and only on live
  // instances: a WEB_ONLY staging copy must never rewrite the persona file
  // (do NOT copy the hook backfill's ungated placement). The ensure heals
  // the two known loss vectors: update.sh --regen-claudemd and a stale
  // dashboard-editor buffer PUT.
  if (!servicesOff) {
    ensureFederationClaudeMdSection()
    // Before the sections it may stand for: their writers read its list.
    ensureSharedRulesSection(MAIN_AGENT_ID)
    ensureAutonomySection(MAIN_AGENT_ID)
    ensureSkillsPathTrapSection(MAIN_AGENT_ID)
    ensureSystemDirectiveAuthSection(MAIN_AGENT_ID)
    ensureAgentIdHeaderSection(MAIN_AGENT_ID)
    ensureMemorySearchLabelSection(MAIN_AGENT_ID)
    ensureMemoryFactChangeSection(MAIN_AGENT_ID)
    ensureFleetAuthSection(MAIN_AGENT_ID)
    ensureEvidenceSection(MAIN_AGENT_ID)
    ensureMcpListChannelSection(MAIN_AGENT_ID)
    ensureMessageCloseSection(MAIN_AGENT_ID)
    // VOICETOKENLEAK1101 PR-A2 (Samu 65192, Marveen 65196): the helper recipes as a marker block only; the body is untouched.
    ensureApiHelperSection(MAIN_AGENT_ID)
    ensureBackgroundCheckpointSection(MAIN_AGENT_ID)
    // ENVATLEAK1114: the backslash the delivery layer puts before an at-sign, explained to the reader.
    ensurePaneAtEscapeSection(MAIN_AGENT_ID)
    // Again, now that the section writers have run: the block's last line names what they left out.
    ensureSharedRulesSection(MAIN_AGENT_ID, 'after-writers')
    // SOULNOLOAD1114: the root SOUL.md's text, copied in with its at-signs neutralized (never an import).
    ensureSoulSection(MAIN_AGENT_ID)
    // TEMPLATEREGENREACH1218: the #3641 owner-alert rule, main agent only (the templates no longer carry it).
    ensureOwnerAlertRuleSection()
  }

  // Owner slash commands (CMD920, spec D-4): the registry the main session's
  // UserPromptSubmit hook (scripts/hooks/marveen-commands.py) dispatches into
  // through POST /api/commands/dispatch, answered without a main-session turn.
  registerBuiltinCommands()
  // /topic exists only with the topics switch on (topic-commands.ts header).
  if (telegramTopicsEnabled()) registerTopicCommands()
  if (!servicesOff) {
    initCustomCommands()
    // The /model hold revert: a one-shot timer at the exact expiry (re-armed
    // here from a hold that survived a restart), with the gate's main sweep as
    // the fallback for a busy session at expiry.
    armHoldExpiryFromFile()
    setMainSweepHook(async (nowMs) => { await sweepModelHold(nowMs); await runPendingWrite(nowMs) })
  }

  // Backfill the PreCompact hook into existing agents' settings.json so the
  // auto-skill / auto-memory flow runs on context compaction. No-op if the
  // agent already has its own hooks block.
  //
  // Guarded: a worktree checkout or a WEB_ONLY staging instance must NEVER
  // register hooks -- its PROJECT_ROOT is temporary, and baking it into the
  // user-global ~/.claude/settings.json leaves stale absolute paths behind
  // once the worktree is deleted. A failing (exit 2) UserPromptSubmit hook
  // then BLOCKS every prompt and deafens the main agent (2026-07-11 incident).
  const hookDecision = shouldRegisterHooks({ projectRoot: PROJECT_ROOT, webOnly, tmpDir: tmpdir() })
  if (!hookDecision.register) {
    logger.info({ reason: hookDecision.reason, projectRoot: PROJECT_ROOT }, 'Hook registration skipped')
  } else {
    try {
      const patched: string[] = []
      const rootPatched: string[] = []
      const stalePatched: string[] = []
      const provPatched: string[] = []
      const egressPatched: string[] = []
      const bashEgressPatched: string[] = []
      const bashEgressUncovered: string[] = []
      const bashParserPatched: string[] = []
      const govPatched: string[] = []
      const copyGatePatched: string[] = []
      const childGuardPatched: string[] = []
      const envelopePatched: string[] = []
      const extraHooksPatched: string[] = []
      const pruned: string[] = []
      // BASH_EGRESS_HOST_ALLOW: the main agent's parser hook lives in the project-local
      // settings and only while the switch is on. FIRST, because ensureBashEgressDeny
      // below reads it to decide whether the main agent may lose the legacy rules.
      if (ensureMainScopeBashEgressParser()) logger.info({ path: '.claude/settings.local.json' }, 'bash-egress-parser --main-scope hook (un)registered to follow BASH_EGRESS_HOST_ALLOW')
      // The main agent's install-local extras (store/extra-hooks.json, "scope": "main") into the same file.
      if (ensureMainScopeExtraHookEntries()) logger.info({ path: '.claude/settings.local.json' }, 'main-scope extra hook entries (store/extra-hooks.json) synced')
      // Include the main agent (MAIN_AGENT_ID) so the voice hook is also seeded
      // into ~/.claude/settings.json alongside existing hooks (e.g. telegram_progress.py).
      // listALLAgentNames, not listAgentNames (HBGATEWIRE826): the
      // .hidden-from-dashboard sentinel is a UI concern, but this loop used it
      // to skip hook-seeding too -- the heartbeat agent therefore ran with
      // ZERO dashboard-side hooks (its kanban-write-gate and
      // digest-provenance-gate included), and heartbeat-worker froze at the
      // partial set from its last pre-hiding seed. Hidden technical workers
      // need the guard hooks MORE than visible agents, not less.
      // A hook the install moved into local-hooks/ counts as ours for the prune below.
      const extraHookNames = extraHookScriptNames(extraHooksConfigPath())
      // HOOKGLOBALPRUNE1207: the pre-v1.38 copies of the main agent's hooks in the user-global settings, which
      // the repo-shipped project settings now run too (each fired twice). Only our own, same event + same matcher.
      const mainUserSettings = agentSettingsPath(MAIN_AGENT_ID)
      try {
        pruned.push(...pruneUserScopeDuplicateHooksFile({
          userSettingsPath: mainUserSettings,
          projectSettingsPaths: [join(PROJECT_ROOT, '.claude', 'settings.json'), join(PROJECT_ROOT, '.claude', 'settings.local.json')],
          liveRoot: PROJECT_ROOT,
          userHooksDir: join(dirname(mainUserSettings), 'hooks'),
          backupDir: join(STORE_DIR, 'hook-prune-backups'),
        }).map((r) => r.command))
      } catch (err) {
        logger.warn({ err }, 'user-scope hook prune failed; the agent hook backfill continues')
      }
      forEachAgentIsolated([MAIN_AGENT_ID, ...listAllAgentNames()], (agentName) => {
        // Self-heal FIRST: drop entries this app previously wrote whose script
        // file no longer exists (e.g. a deleted worktree instance's paths), so
        // the re-registration below lands on a clean, unblocked settings file.
        pruned.push(...pruneStaleHooksFromSettingsFile(agentSettingsPath(agentName), extraHookNames, PROJECT_ROOT))
        if (ensureAgentHooks(agentName)) patched.push(agentName)
        // HOSTMOVE923: same guard as the hook writes -- a worktree instance must
        // not re-anchor the live fleet's CLAUDE.md onto ITS root.
        if (ensureProjectRootInClaudeMd(agentName)) rootPatched.push(agentName)
        if (ensureAgentStalenessHook(agentName)) stalePatched.push(agentName)
        if (ensureAgentProvenanceHook(agentName)) provPatched.push(agentName)
        if (ensureEgressGate(agentName)) egressPatched.push(agentName)
        // The Bash egress deny needs the main agent's OWN config dir: its
        // nominal settings path is the shared ~/.claude, which is also the
        // operator's own interactive shell, and the operator asked to stay out
        // of the rule while the fleet stays in it. Null -> no separate scope
        // exists on this install, so nothing is written and it is reported
        // rather than decided quietly.
        const bashDenyDir = agentName === MAIN_AGENT_ID ? mainAgentConfigDirIfSeparate() : null
        if (agentName === MAIN_AGENT_ID && !bashDenyDir) bashEgressUncovered.push(agentName)
        else if (ensureBashEgressDeny(agentName, bashDenyDir)) bashEgressPatched.push(agentName)
        if (agentName === MAIN_AGENT_ID && ensureMainAgentEffortEnv(bashDenyDir)) {
          logger.info({ agent: agentName }, 'AGENT_EFFORT_LEVEL written into the main agent config-dir settings.json (next session start)')
        }
        if (ensureBashEgressParser(agentName)) bashParserPatched.push(agentName)
        if (ensureGovernanceGateCommands(agentName)) govPatched.push(agentName)
        if (ensureTelegramCopyGate(agentName)) copyGatePatched.push(agentName)
        if (ensureSlackCopyGate(agentName) && !copyGatePatched.includes(agentName)) copyGatePatched.push(agentName)
        if (ensureDiscordCopyGate(agentName) && !copyGatePatched.includes(agentName)) copyGatePatched.push(agentName)
        if (ensureTeamsCopyGate(agentName) && !copyGatePatched.includes(agentName)) copyGatePatched.push(agentName)
        if (ensureGromzoCopyGate(agentName) && !copyGatePatched.includes(agentName)) copyGatePatched.push(agentName)
        if (ensureChildClaudeGuard(agentName)) childGuardPatched.push(agentName)
        if (ensureWebSearchEnvelope(agentName)) envelopePatched.push(agentName)
        // Install-local extras (store/extra-hooks.json) LAST: after every
        // built-in backfill above, so they stay behind the built-in gates.
        if (ensureExtraHookEntries(agentName)) extraHooksPatched.push(agentName)
        ensureQuarantineReader(agentName)
      }, (agentName, err) => logger.warn({ err, agent: agentName }, 'Agent hook backfill failed for one agent; the others continue (ROSTERALIAS1026)'))
      // EGRESSRENDER824: a grant added to store/egress-allowlist.json must
      // reach the reader PROMPT copies without waiting for the next boot --
      // the egress-gate hook reads the JSON live, the prompt copies do not.
      // DELIBERATELY inside the hookDecision.register branch: a worktree /
      // sandbox instance must not start re-rendering the shared agent
      // definitions any more than it may register hooks -- the same isolation
      // rule that guards the settings writes above guards this watcher.
      watchEgressAllowlistForReaderRender(listAgentNames, (agents) =>
        logger.info({ agents }, 'quarantine-reader definitions re-rendered after egress-allowlist.json change'))
      // EGRESSSELFEDIT824: hash baseline + a report of every change to the allowlist, by any
      // route. Same placement as the re-render watcher: only the instance that owns the hooks
      // watches the shared store, a worktree / sandbox instance does not.
      watchEgressAllowlistBaseline(STORE_DIR, queueAllowlistReport)
      if (pruned.length) logger.info({ pruned }, 'Stale hook entries pruned from agent settings.json')
      if (patched.length) logger.info({ patched }, 'PreCompact hook backfilled into agent settings.json')
      if (rootPatched.length) logger.info({ patched: rootPatched }, 'CLAUDE.md install-anchored paths re-anchored on the current PROJECT_ROOT (HOSTMOVE923)')
      if (stalePatched.length) logger.info({ patched: stalePatched }, 'staleness-guard UserPromptSubmit hook backfilled into agent settings.json')
      if (provPatched.length) logger.info({ patched: provPatched }, 'provenance-gate UserPromptSubmit hook backfilled into agent settings.json')
      if (egressPatched.length) logger.info({ patched: egressPatched }, 'egress-gate WebFetch hook backfilled into agent settings.json')
      if (bashEgressPatched.length) logger.info({ patched: bashEgressPatched }, 'Bash egress deny rules backfilled into agent settings.json (permissions.deny)')
      if (bashEgressUncovered.length) logger.warn({ agents: bashEgressUncovered },
        'Bash egress deny NOT applied to the main agent: it runs on the shared user config root, which is also the operator\'s own shell. Give it a config dir of its own (MAIN_AGENT_ISOLATED_CONFIG / MAIN_AGENT_CONFIG_DIR) to cover it without covering the operator.')
      if (bashParserPatched.length) logger.info({ patched: bashParserPatched }, 'bash-egress-parser Bash hook backfilled into agent settings.json (EGRESSPARSER923)')
      if (govPatched.length) logger.info({ patched: govPatched }, 'governance gate hook commands upgraded to absolute node path in agent settings.json')
      if (copyGatePatched.length) logger.info({ patched: copyGatePatched }, 'outgoing-copy-gate wired onto the Telegram send tools in agent settings.json (GATECOPY828)')
      if (childGuardPatched.length) logger.info({ patched: childGuardPatched }, 'child-claude channel guard wired onto Bash in agent settings.json (CHILDCLAUDEPOLLER1010)')
      if (envelopePatched.length) logger.info({ patched: envelopePatched }, 'WebSearch untrusted-content envelope wired as PostToolUse in agent settings.json (MARVEENGAPS1020)')
      if (extraHooksPatched.length) logger.info({ patched: extraHooksPatched }, 'install-local extra hook entries (store/extra-hooks.json) synced into agent settings.json')
    } catch (err) {
      logger.warn({ err }, 'Agent hook backfill skipped')
    }
  }

  // A second instance (a worktree checkout, a temp root, WEB_ONLY staging) never seeds the user-global scheduled
  // tasks dir: it reads the "removed default" tombstones from its OWN store, so it could write back a default the
  // owner deleted, and every task it writes is the live fleet's (Ábel 64492, Dani 64510; measured 2026-11-01 15:23 on
  // a worktree instance). The same decision as the hook registration above.
  // The rotation heartbeat task below is the same class (Dani 64715): it writes the global dir too, its tombstone
  // and its switch (CLAUDE_ROTATION_ENABLED) are the instance's own.
  if (!hookDecision.register) {
    logger.info({ reason: hookDecision.reason }, 'Default scheduled tasks not seeded (second instance)')
  } else {
    try {
      ensureDefaultScheduledTasks()
      logger.info('Default scheduled tasks seeded')
    } catch (err) {
      logger.warn({ err }, 'Scheduled tasks seed skipped')
    }

    // PLANROTATEDEADLOCK1115 P5: the plan rotation runs in the backend (startRotationBackend above), so the old
    // main-agent task is no longer seeded; it is retired here instead, in the branch its seed used (it writes the
    // user-global dir too) and only with the services on, like the backend: an unedited seed is removed, an edited
    // one switched off and the owner told once. Under the rotation lock: it writes the side-car.
    if (!servicesOff) {
      void withRotationLock(() => retireRotationHeartbeatTask(defaultRotationBackendDeps()))
        .then((r) => { if (r.result !== 'none') logger.info({ result: r.result, told: r.told }, 'Old Claude rotation heartbeat task retired') })
        .catch((err) => logger.warn({ err }, 'Old Claude rotation heartbeat task retirement failed'))
    }
  }

  // The orphan sweep kills a background task's tmux session past its time limit; a second instance reads a copied
  // database, so it could stop a LIVE fleet session on the shared tmux server (Dani 64963, Samu 64966).
  if (!servicesOff) {
    sweepOrphanedBackgroundTasks().catch(err => logger.warn({ err }, 'Background task sweep skipped'))
  }

  try {
    const swept = sweepOrphanTaskStates(Date.now())
    if (swept > 0) logger.info({ swept }, 'Orphan agent task-state records swept')
  } catch (err) {
    logger.warn({ err }, 'Task-state orphan sweep skipped')
  }

  const origClose = server.close.bind(server)
  server.close = (cb?: (err?: Error) => void) => {
    clearInterval(routerInterval)
    clearInterval(scheduleInterval)
    clearInterval(promiseInterval)
    clearInterval(heartbeatGapInterval)
    rotationBackend?.stop()
    if (pluginMonitorInterval) clearInterval(pluginMonitorInterval)
    voiceTokenServer?.stop()
    vaultKeyServer?.stop()
    gromzoCommands?.stop()
    workerLivenessCancelled = true
    if (workerLivenessInterval) clearInterval(workerLivenessInterval)
    clearInterval(channelHealthInterval)
    if (channelIntakeInterval) clearInterval(channelIntakeInterval)
    if (stopTelegramInboundReplay) stopTelegramInboundReplay()
    if (stopChannelDropGuard) stopChannelDropGuard()
    if (teamsCredentialInterval) clearInterval(teamsCredentialInterval)
    if (costsSyncInterval) clearInterval(costsSyncInterval)
    clearInterval(stuckInputInterval)
    if (messageSeenInterval) clearInterval(messageSeenInterval)
    if (midTurnCommandInterval) clearInterval(midTurnCommandInterval)
    clearInterval(stuckToolCallInterval)
    if (inboxNudgeInterval) clearInterval(inboxNudgeInterval)
    if (reauthHealerInterval) clearInterval(reauthHealerInterval)
    clearInterval(autoRestartInterval)
    clearInterval(modelFallbackInterval)
    clearInterval(modelLimitInterval)
    clearInterval(kanbanArchiveInterval)
    clearInterval(contextGuardInterval)
    clearInterval(approvalTimeoutInterval)
    clearInterval(approvalReactionInterval)
    clearInterval(authSessionSweepInterval)
    eventLoopLag.stop()
    clearInterval(updateCheckerInterval)
    if (federationPollerInterval) clearInterval(federationPollerInterval)
    if (capabilityRunnerInterval) clearInterval(capabilityRunnerInterval)
    clearInterval(tokenCollectInterval)
    return origClose(cb)
  }

  return server
}
