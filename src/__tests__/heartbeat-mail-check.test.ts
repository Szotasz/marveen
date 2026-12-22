import { describe, it, expect } from 'vitest'
import { formatMailCheckLine } from '../heartbeat.js'

// HEARTBEATMAILCMD1215: the heartbeat's mail instruction is configurable per install.
describe('formatMailCheckLine', () => {
  it('without HEARTBEAT_MAIL_CHECK the default MCP instruction stays', () => {
    const line = formatMailCheckLine('')
    expect(line).toContain('search_emails')
    expect(line).not.toContain('NEM letezik')
  })

  it('with a command set, the command is named and the missing MCP tool is not read as no mail access', () => {
    const line = formatMailCheckLine('python3 /opt/x/scripts/gmail.py unread --hours 2 --json')
    expect(line).toContain('python3 /opt/x/scripts/gmail.py unread --hours 2 --json')
    expect(line).toContain('search_emails MCP-eszkoz ebben a telepitesben NEM letezik')
    expect(line).not.toContain('MCP-n keresztul')
  })
})
