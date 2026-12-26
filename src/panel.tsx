// Components panel using Catalog 1 primitives compatible with Orca >=1.4.246.
import {
  atom,
  Badge,
  Button,
  Card,
  Heading,
  Input,
  List,
  ListItem,
  plugin,
  read,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Switch,
  Text,
  type PanelContext
} from 'orca'
import { PROVIDER_PRESET_LIST, PROVIDER_PRESETS } from './mail/providers.ts'
import type {
  ConnectionTestResult,
  ProviderPresetId,
  RouterSnapshot,
  SecretProtectionStatus,
  TlsMode
} from './types.ts'

const snapshotAtom = atom<RouterSnapshot | null>(null)
const checkingProtectionAtom = atom<boolean>(false)
const testingAtom = atom<boolean>(false)
const formErrorAtom = atom<string | null>(null)

let snapshotEventVersion = 0
let latestDiagRequestSeq = 0

const presetAtom = atom<ProviderPresetId>('163')
const hostAtom = atom<string>(PROVIDER_PRESETS['163'].host)
const portAtom = atom<string>(String(PROVIDER_PRESETS['163'].port))
const tlsModeAtom = atom<TlsMode>(PROVIDER_PRESETS['163'].tlsMode)
const sendImapIdAtom = atom<boolean>(PROVIDER_PRESETS['163'].sendImapId)
const folderAtom = atom<string>('INBOX')
const usernameAtom = atom<string>('')
const passwordAtom = atom<string>('')
const proxyUrlAtom = atom<string>('')
const dateSinceAtom = atom<string>('')
const dateUntilAtom = atom<string>('')

const PRESET_OPTIONS = PROVIDER_PRESET_LIST.map((preset) => ({
  value: preset.id,
  label: preset.label
}))

const TLS_OPTIONS = [
  { value: 'tls', label: 'SSL/TLS (推荐 993)' },
  { value: 'starttls', label: 'STARTTLS (推荐 143)' }
]

function protectionBadge(status: SecretProtectionStatus | null): {
  tone: 'neutral' | 'success' | 'warning'
  text: string
} {
  if (status === 'os-keyring') {
    return { tone: 'success', text: '系统钥匙串可用' }
  }
  if (status === 'unavailable') {
    return { tone: 'warning', text: '安全存储不可用' }
  }
  return { tone: 'neutral', text: '检测中' }
}

function idStatusLabel(result: ConnectionTestResult): string {
  switch (result.idHandshake.status) {
    case 'ok':
      return '成功'
    case 'unsupported':
      return '服务端不支持（已兼容跳过）'
    case 'failed':
      return '失败'
    default:
      return '未发送'
  }
}

function applyPreset(nextId: string): void {
  const preset = PROVIDER_PRESETS[nextId as ProviderPresetId]
  if (!preset) return
  set(presetAtom, preset.id)
  set(hostAtom, preset.host)
  set(portAtom, String(preset.port))
  set(tlsModeAtom, preset.tlsMode)
  set(sendImapIdAtom, preset.sendImapId)
  set(formErrorAtom, null)
}

async function refreshProtection(): Promise<void> {
  if (read(checkingProtectionAtom)) return
  set(checkingProtectionAtom, true)
  const requestVersion = snapshotEventVersion
  try {
    const answer = await plugin.request('router.checkProtection')
    const current = read(snapshotAtom)
    if (current && requestVersion === snapshotEventVersion) {
      set(snapshotAtom, { ...current, secretProtection: answer.status })
    }
  } catch (err) {
    set(formErrorAtom, `检测系统安全存储失败：${err instanceof Error ? err.message : String(err)}`)
  } finally {
    set(checkingProtectionAtom, false)
  }
}

async function runDiagnostic(): Promise<void> {
  if (read(testingAtom)) return
  set(formErrorAtom, null)

  const host = read(hostAtom).trim()
  const portNum = Number(read(portAtom).trim())
  const username = read(usernameAtom).trim()
  const password = read(passwordAtom)
  const folder = read(folderAtom).trim() || 'INBOX'
  const proxyUrl = read(proxyUrlAtom).trim()
  const dateSince = read(dateSinceAtom).trim()
  const dateUntil = read(dateUntilAtom).trim()

  if (!host) {
    set(formErrorAtom, '请填写 IMAP 服务器地址。')
    return
  }
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    set(formErrorAtom, '端口必须为 1–65535 之间的整数。')
    return
  }
  if (!username) {
    set(formErrorAtom, '请填写登录用户名或邮箱地址。')
    return
  }
  if (!password) {
    set(formErrorAtom, '请填写 IMAP 授权码或应用专用密码。')
    return
  }

  // Clear in-memory password and any credential-bearing proxy URL before dispatching.
  set(passwordAtom, '')
  if (proxyUrl && proxyUrl.includes('@')) {
    set(proxyUrlAtom, '')
  }
  set(testingAtom, true)
  const requestVersion = snapshotEventVersion
  latestDiagRequestSeq += 1
  const diagSeq = latestDiagRequestSeq
  try {
    const requestInput = {
      preset: read(presetAtom),
      host,
      port: portNum,
      tlsMode: read(tlsModeAtom),
      username,
      password,
      folder,
      sendImapId: read(sendImapIdAtom),
      previewLimit: 5,
      ...(proxyUrl ? { proxyUrl } : {}),
      ...(dateSince ? { dateSince } : {}),
      ...(dateUntil ? { dateUntil } : {})
    }
    const result = await plugin.request('router.testConnection', requestInput)
    const current = read(snapshotAtom)
    if (current && requestVersion === snapshotEventVersion && diagSeq === latestDiagRequestSeq) {
      set(snapshotAtom, { ...current, lastDiagnostic: result })
    }
  } catch (err) {
    set(formErrorAtom, `诊断请求失败：${err instanceof Error ? err.message : String(err)}`)
  } finally {
    set(passwordAtom, '')
    set(testingAtom, false)
  }
}

export function setup(ctx: PanelContext): void {
  snapshotEventVersion = 0
  latestDiagRequestSeq = 0
  ctx.subscriptions.push(
    plugin.on('router.snapshotChanged', (next) => {
      snapshotEventVersion += 1
      set(snapshotAtom, next)
    })
  )
  const requestVersion = snapshotEventVersion
  void plugin
    .request('router.getSnapshot')
    .then((next) => {
      if (requestVersion === snapshotEventVersion) {
        set(snapshotAtom, next)
      }
    })
    .catch((err) => {
      set(formErrorAtom, `读取插件状态失败：${err instanceof Error ? err.message : String(err)}`)
    })
}

export default function Panel() {
  const snapshot = read(snapshotAtom)
  const testing = read(testingAtom)
  const checkingProtection = read(checkingProtectionAtom)
  const formError = read(formErrorAtom)
  const presetId = read(presetAtom)
  const currentPreset = PROVIDER_PRESETS[presetId]
  const badge = protectionBadge(snapshot?.secretProtection ?? null)
  const diagnostic = snapshot?.lastDiagnostic ?? null

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Row gap="xs" align="center">
          <Heading level={2}>IMAP Router</Heading>
          <Badge tone="neutral">{snapshot?.pluginVersion ?? '0.1.1'}</Badge>
        </Row>
        <Badge tone={badge.tone}>{badge.text}</Badge>
      </Row>

      <Text muted size="xs">
        当前为 Phase 1 只读连接诊断面板：仅验证登录、RFC 2971 ID、IDLE 能力与文件夹摘要，不会修改远端未读状态、不会落盘归档或自动后台监听。
      </Text>

      <Row justify="between" align="center">
        <Text size="xs" muted>
          授权码不会写入配置存储；诊断发起后将立即清除输入值。
        </Text>
        <Button
          size="xs"
          variant="ghost"
          icon="refresh"
          disabled={checkingProtection}
          onPress={refreshProtection}
        >
          复检钥匙串
        </Button>
      </Row>

      {snapshot?.secretProtection === 'unavailable' ? (
        <Card title="安全存储提醒">
          <Text size="xs" tone="warning">
            未检测到可用的系统钥匙串（os-keyring）。正式配置保存功能将在安全存储可用时启用，拒绝明文回退。
          </Text>
        </Card>
      ) : null}

      <Separator />

      <Card title="只读连接诊断" description={currentPreset.hint}>
        <Stack gap="sm">
          <Select
            label="邮箱预设"
            value={presetId}
            options={PRESET_OPTIONS}
            onChange={applyPreset}
          />
          <Input
            label="IMAP 服务器"
            value={read(hostAtom)}
            placeholder="imap.example.com"
            onChange={(value) => set(hostAtom, value)}
          />
          <Row gap="sm" align="end">
            <Input
              label="端口"
              value={read(portAtom)}
              placeholder="993"
              onChange={(value) => set(portAtom, value)}
            />
            <Select
              label="加密方式"
              value={read(tlsModeAtom)}
              options={TLS_OPTIONS}
              onChange={(value) => set(tlsModeAtom, value as TlsMode)}
            />
          </Row>
          <Input
            label="监听文件夹"
            value={read(folderAtom)}
            placeholder="INBOX"
            onChange={(value) => set(folderAtom, value)}
          />
          <Input
            label="用户名 / 邮箱"
            value={read(usernameAtom)}
            placeholder="user@example.com"
            onChange={(value) => set(usernameAtom, value)}
          />
          <Input
            label="授权码 / 密码"
            type="password"
            value={read(passwordAtom)}
            placeholder="仅用于本次只读诊断，不落盘"
            onChange={(value) => set(passwordAtom, value)}
          />
          <Input
            label="代理地址（可选）"
            value={read(proxyUrlAtom)}
            placeholder="http://127.0.0.1:7890 或 socks5://127.0.0.1:1080"
            onChange={(value) => set(proxyUrlAtom, value)}
          />
          <Row gap="sm" align="end">
            <Input
              label="预览起始日期（可选）"
              value={read(dateSinceAtom)}
              placeholder="YYYY-MM-DD"
              onChange={(value) => set(dateSinceAtom, value)}
            />
            <Input
              label="预览结束日期（可选）"
              value={read(dateUntilAtom)}
              placeholder="YYYY-MM-DD"
              onChange={(value) => set(dateUntilAtom, value)}
            />
          </Row>
          <Switch
            label="登录后发送 RFC 2971 ID 握手（163/126/QQ 建议开启）"
            checked={read(sendImapIdAtom)}
            onChange={(checked) => set(sendImapIdAtom, checked)}
          />
          {formError ? (
            <Text size="xs" tone="danger">
              {formError}
            </Text>
          ) : null}
          <Row gap="xs" align="center">
            <Button
              variant="solid"
              tone="accent"
              icon="play"
              disabled={testing}
              onPress={runDiagnostic}
            >
              {testing ? '诊断中...' : '执行只读诊断'}
            </Button>
            {testing ? <Spinner label="正在执行只读 IMAP 诊断" labelHidden /> : null}
          </Row>
        </Stack>
      </Card>

      {diagnostic ? (
        <Card
          title={diagnostic.ok ? '诊断结果：连接成功' : '诊断结果：连接失败'}
          description={`${diagnostic.host}:${diagnostic.port} · ${diagnostic.folder} · ${diagnostic.latencyMs}ms`}
        >
          <Stack gap="xs">
            <Row gap="xs" wrap>
              <Badge tone={diagnostic.ok ? 'success' : 'danger'}>
                {diagnostic.ok ? '只读连通正常' : diagnostic.errorCode ?? 'failed'}
              </Badge>
              {diagnostic.idleSupported === true ? (
                <Badge tone="success">支持 IDLE 实时推送</Badge>
              ) : diagnostic.idleSupported === false ? (
                <Badge tone="warning">不支持 IDLE（将自动轮询）</Badge>
              ) : null}
              {diagnostic.recommendedMode ? (
                <Badge tone="accent">
                  建议模式：{diagnostic.recommendedMode === 'idle' ? 'IDLE 实时推送' : '定时轮询'}
                </Badge>
              ) : null}
              {diagnostic.ok && diagnostic.dateRangeStatus === 'incomplete' ? (
                <Badge tone="warning">日期检索未完成</Badge>
              ) : null}
            </Row>

            {diagnostic.recommendedModeReason ? (
              <Text size="xs" muted>
                {diagnostic.recommendedModeReason}
              </Text>
            ) : null}

            <Text size="xs">RFC 2971 ID 握手：{idStatusLabel(diagnostic)}</Text>

            {diagnostic.ok ? (
              <Text size="xs">
                邮件总数：{diagnostic.exists ?? '-'} · UIDVALIDITY：{diagnostic.uidValidity ?? '-'} · UIDNEXT：{diagnostic.uidNext ?? '-'}
              </Text>
            ) : null}

            {diagnostic.dateRangeStatus === 'incomplete' ? (
              <Text size="xs" tone="warning">
                {diagnostic.dateRangeError ?? '连接与只读检查已成功，但该日期范围检索超出时间或响应预算，请缩小日期范围重试。'}
              </Text>
            ) : diagnostic.dateRangeMatchCount !== null ? (
              <Text size="xs">指定日期区间命中：{diagnostic.dateRangeMatchCount} 封</Text>
            ) : null}

            {diagnostic.error ? (
              <Text size="xs" tone="danger">
                错误：{diagnostic.error}
              </Text>
            ) : null}

            {diagnostic.previews.length > 0 ? (
              <Stack gap="xs">
                <Separator />
                <Text size="xs" weight="medium">
                  最近邮件只读摘要（最多 5 封，未改动未读标志）
                </Text>
                <List label="只读邮件摘要列表">
                  {diagnostic.previews.map((item) => (
                    <ListItem
                      key={String(item.uid)}
                      icon="file-text"
                      title={item.subject || '(无主题)'}
                      description={`UID ${item.uid} · ${item.fromAddress || '未知发件人'} · 附件 ${item.attachmentCount} · 结构 ${item.structureStatus}`}
                    />
                  ))}
                </List>
              </Stack>
            ) : null}
          </Stack>
        </Card>
      ) : null}
    </Stack>
  )
}
