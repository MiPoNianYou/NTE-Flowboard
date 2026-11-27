import type { ReactNode } from 'react'
import { render as renderBase, screen, fireEvent, act, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { CloudSyncSection } from '../../../../src/features/cloud-synchronization/ui/CloudSyncSection'
import { LocalUiPreferencesProvider } from '../../../../src/shared/context/LocalUiPreferencesContext'

function render(ui: ReactNode) {
  return renderBase(<LocalUiPreferencesProvider>{ui}</LocalUiPreferencesProvider>)
}

const mockNotConfiguredProps = {
  syncStatus: 'disconnected' as const,
  lastSyncTime: null,
  syncError: null,
  isConfigured: false,
  hasPendingLocalChanges: false,
  backgroundSyncStatus: 'ready' as const,
  requiresDatabaseUpgrade: false,
  onSetupSupabase: vi.fn(async () => ({ ok: true as const })),
  onTriggerSync: vi.fn(async () => ({ ok: true as const })),
  onTeardownSupabase: vi.fn(),
  onClearSyncError: vi.fn(),
}

const mockConfiguredProps = {
  syncStatus: 'connected' as const,
  lastSyncTime: new Date().toISOString(),
  syncError: null,
  isConfigured: true,
  hasPendingLocalChanges: false,
  backgroundSyncStatus: 'ready' as const,
  requiresDatabaseUpgrade: false,
  onSetupSupabase: vi.fn(async () => ({ ok: true as const })),
  onTriggerSync: vi.fn(async () => ({ ok: true as const })),
  onTeardownSupabase: vi.fn(),
  onClearSyncError: vi.fn(),
}

function expectDisclosure(label: string) {
  const toggle = screen.getByRole('button', { name: label })
  const contentId = toggle.getAttribute('aria-controls')
  const content = document.getElementById(contentId!)

  expect(toggle.tagName).toBe('BUTTON')
  expect(toggle).toHaveAttribute('aria-expanded', 'false')
  expect(contentId).toBeTruthy()
  expect(content).toHaveAttribute('aria-hidden', 'true')
  expect(content).toHaveAttribute('inert')

  fireEvent.click(toggle)

  expect(toggle).toHaveAttribute('aria-expanded', 'true')
  expect(content).toHaveAttribute('aria-hidden', 'false')
  expect(content).not.toHaveAttribute('inert')
}

describe('CloudSyncSection', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  describe('not configured', () => {
    it('should render an initially disabled setup form and its description', () => {
      render(<CloudSyncSection {...mockNotConfiguredProps} />)

      expect(screen.getByText('Project URL', { selector: 'label' })).toBeInTheDocument()
      expect(screen.getByText('Publishable Key')).toBeInTheDocument()
      expect(screen.getByText('连接 Supabase').closest('button')).toBeDisabled()
      expect(screen.getByText(/通过 Supabase 在多设备间同步清单数据/)).toBeInTheDocument()
    })

    it('should submit trimmed Supabase credentials', async () => {
      const onSetupSupabase = vi.fn().mockResolvedValue({ ok: true })
      render(<CloudSyncSection {...mockNotConfiguredProps} onSetupSupabase={onSetupSupabase} />)

      fireEvent.change(screen.getByLabelText('Project URL'), {
        target: { value: '  https://project.supabase.co  ' },
      })
      fireEvent.change(screen.getByLabelText('Publishable Key'), {
        target: { value: '  sb_publishable_key  ' },
      })
      fireEvent.click(screen.getByRole('button', { name: '连接 Supabase' }))

      await waitFor(() =>
        expect(onSetupSupabase).toHaveBeenCalledWith(
          'https://project.supabase.co',
          'sb_publishable_key',
        ),
      )
    })

    it('should expose the setup SQL as a native disclosure button', () => {
      render(<CloudSyncSection {...mockNotConfiguredProps} />)
      expectDisclosure('SQL 建表脚本')
    })

    it('should keep setup SQL copying independent from disclosure state', () => {
      const writeText = vi.fn()
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText },
      })
      render(<CloudSyncSection {...mockNotConfiguredProps} />)

      const toggle = screen.getByRole('button', { name: 'SQL 建表脚本' })
      const copyButton = screen.getByRole('button', { name: '复制 SQL' })

      expect(toggle.contains(copyButton)).toBe(false)
      fireEvent.click(copyButton)

      expect(writeText).toHaveBeenCalledOnce()
      expect(toggle).toHaveAttribute('aria-expanded', 'false')
    })

    it('should connect the mobile setup guide button to its content', () => {
      const { container } = render(<CloudSyncSection {...mockNotConfiguredProps} mobile />)

      const toggle = screen.getByRole('button', { name: '配置说明' })
      const content = document.getElementById(toggle.getAttribute('aria-controls')!)
      const mobileCards = container.querySelectorAll('.mobile-settings-surface')

      expect(toggle).toHaveAttribute('aria-expanded', 'false')
      expect(content).toHaveAttribute('aria-hidden', 'true')
      expect(content).toHaveAttribute('inert')
      expect(mobileCards).toHaveLength(2)

      fireEvent.click(toggle)

      expect(toggle).toHaveAttribute('aria-expanded', 'true')
      expect(content).toHaveAttribute('aria-hidden', 'false')
      expect(content).not.toHaveAttribute('inert')
    })

    it('should show key when toggled', () => {
      render(<CloudSyncSection {...mockNotConfiguredProps} />)
      const keyInput = screen
        .getByText('Publishable Key')
        .closest('.input-group')!
        .querySelector('input') as HTMLInputElement
      expect(keyInput.type).toBe('password')
      fireEvent.click(screen.getByLabelText('显示密钥'))
      expect(keyInput.type).toBe('text')
    })

    it('should show the error returned by the setup command', async () => {
      const onSetupSupabase = vi.fn().mockResolvedValue({ ok: false, error: '连接失败' })
      render(<CloudSyncSection {...mockNotConfiguredProps} onSetupSupabase={onSetupSupabase} />)

      fireEvent.change(screen.getByLabelText('Project URL'), {
        target: { value: 'https://project.supabase.co' },
      })
      fireEvent.change(screen.getByLabelText('Publishable Key'), {
        target: { value: 'sb_publishable_key' },
      })
      fireEvent.click(screen.getByRole('button', { name: '连接 Supabase' }))

      expect(await screen.findByText('连接失败')).toBeInTheDocument()
    })
  })

  describe('configured', () => {
    it('should hide the upgrade card when conditional writes are available', () => {
      render(<CloudSyncSection {...mockConfiguredProps} />)

      expect(screen.queryByText('后台同步数据库升级')).not.toBeInTheDocument()
    })

    it('should show the upgrade card when conditional writes are unavailable', () => {
      render(<CloudSyncSection {...mockConfiguredProps} backgroundSyncStatus="upgrade-required" />)

      expect(screen.getByText('后台同步数据库升级')).toBeInTheDocument()
    })

    it('should keep a preserved queue notice separate from the current project upgrade state', () => {
      const { rerender } = render(
        <CloudSyncSection
          {...mockConfiguredProps}
          backgroundSyncStatus="preserved-other-project"
        />,
      )

      expect(screen.getByText('已保留其他项目的待传记录')).toBeInTheDocument()
      expect(screen.queryByText('后台同步数据库升级')).not.toBeInTheDocument()

      rerender(
        <LocalUiPreferencesProvider>
          <CloudSyncSection
            {...mockConfiguredProps}
            backgroundSyncStatus="preserved-other-project"
            requiresDatabaseUpgrade
          />
        </LocalUiPreferencesProvider>,
      )
      expect(screen.getByText('后台同步数据库升级')).toBeInTheDocument()
    })

    it('should render connected sync controls and background sync status', () => {
      render(<CloudSyncSection {...mockConfiguredProps} />)

      expect(screen.getByText('已连接')).toBeInTheDocument()
      expect(screen.getByText('云端数据已是最新')).toBeInTheDocument()
      expect(screen.getByText(/上次同步/)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '手动同步' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '断开连接' })).toBeInTheDocument()
      expect(screen.getByText('后台补传')).toBeInTheDocument()
      expect(screen.getByText('可在关闭页面后继续补传')).toBeInTheDocument()
      expect(screen.queryByText('后台同步数据库升级')).not.toBeInTheDocument()
    })

    it('should call onTriggerSync when manual sync clicked', async () => {
      const onTriggerSync = vi.fn().mockResolvedValue(undefined)
      render(<CloudSyncSection {...mockConfiguredProps} onTriggerSync={onTriggerSync} />)
      fireEvent.click(screen.getByText('手动同步').closest('button')!)
      expect(onTriggerSync).toHaveBeenCalledOnce()
    })

    it('only retries an eligible queued order on explicit click and prevents duplicate retry', async () => {
      let resolveRetry!: () => void
      const retryResult = new Promise<void>((resolve) => {
        resolveRetry = resolve
      })
      const onRetryQueuedOrder = vi.fn(() => retryResult)
      const onTriggerSync = vi.fn(async () => ({ ok: true as const }))
      const props = {
        ...mockConfiguredProps,
        syncError: '云端数据已变化',
        onTriggerSync,
      }
      const [retryName, syncName] = ['按云端版本重试排序', '手动同步']
      const { rerender } = render(<CloudSyncSection {...props} />)

      expect(screen.queryByRole('button', { name: retryName })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: syncName })).toBeEnabled()
      rerender(
        <LocalUiPreferencesProvider>
          <CloudSyncSection {...props} onRetryQueuedOrder={onRetryQueuedOrder} />
        </LocalUiPreferencesProvider>,
      )
      const retry = screen.getByRole('button', { name: retryName })
      expect(onRetryQueuedOrder).not.toHaveBeenCalled()

      fireEvent.click(retry)
      expect(retry).toBeDisabled()
      expect(retry).toHaveAttribute('aria-busy', 'true')
      expect(screen.queryByRole('button', { name: syncName })).not.toBeInTheDocument()
      fireEvent.click(retry)
      expect(onRetryQueuedOrder).toHaveBeenCalledOnce()
      expect(onTriggerSync).not.toHaveBeenCalled()

      await act(async () => resolveRetry())
      await waitFor(() => expect(retry).toBeEnabled())
      expect(screen.getByText('云端数据已变化')).toBeInTheDocument()
    })

    it('keeps the queued order retry visible after the ordinary error is cleared', () => {
      render(
        <CloudSyncSection
          {...mockConfiguredProps}
          backgroundSyncStatus="conflict"
          onRetryQueuedOrder={vi.fn()}
        />,
      )

      expect(screen.getByText('云端数据已变，本地改动已保留')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '按云端版本重试排序' })).toBeEnabled()
    })

    it('should expose snapshot recovery without claiming the cloud is up to date', async () => {
      const onRecoverPending = vi.fn(async () => ({ ok: true as const }))
      render(
        <CloudSyncSection
          {...mockConfiguredProps}
          hasPendingLocalChanges
          backgroundSyncStatus="preserved-pending"
          recoveryStatus="pending"
          onRecoverPending={onRecoverPending}
        />,
      )

      expect(screen.getByText('需要恢复待传记录')).toBeInTheDocument()
      expect(screen.getByText('需要重建待传记录')).toBeInTheDocument()
      expect(screen.getByText('本地快照尚未安全写入云端')).toBeInTheDocument()
      expect(screen.queryByText('云端数据已是最新')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: '手动同步' })).toBeDisabled()

      fireEvent.click(screen.getByRole('button', { name: '重建待传记录' }))
      await waitFor(() => expect(onRecoverPending).toHaveBeenCalledOnce())
    })

    it('should retry a recovery conflict safely using the latest cloud timestamp', async () => {
      const onRecoverPending = vi.fn(async () => ({ ok: true as const }))
      const onRetryQueuedOrder = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
      render(
        <CloudSyncSection
          {...mockConfiguredProps}
          hasPendingLocalChanges
          backgroundSyncStatus="conflict"
          recoveryStatus="conflict"
          recoveryRemoteUpdatedAt="2026-08-04T12:30:00.000Z"
          onRecoverPending={onRecoverPending}
          onRetryQueuedOrder={onRetryQueuedOrder}
        />,
      )

      expect(screen.getByText('云端数据已变化')).toBeInTheDocument()
      expect(screen.getByText(/^云端更新时间:/)).toBeInTheDocument()
      expect(screen.getByText('云端数据已更新，可按最新云端时间安全重试')).toBeInTheDocument()
      expect(
        screen.getByText(
          '将按检测到的最新云端时间重试恢复；如果云端再次变化，系统会保留本地记录，不会直接覆盖云端数据。',
        ),
      ).toBeInTheDocument()
      expect(screen.getAllByRole('button', { name: '按最新云端时间重试' })).toHaveLength(1)
      expect(screen.queryByRole('button', { name: '按云端版本重试排序' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /覆盖|取消恢复/ })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: '手动同步' })).toBeDisabled()

      fireEvent.click(screen.getByRole('button', { name: '按最新云端时间重试' }))
      await waitFor(() => expect(onRecoverPending).toHaveBeenCalledOnce())
    })

    it('should require confirmation before disconnecting', () => {
      const onTeardownSupabase = vi.fn().mockResolvedValue({ ok: true })
      render(<CloudSyncSection {...mockConfiguredProps} onTeardownSupabase={onTeardownSupabase} />)
      const button = screen.getByLabelText('断开连接')

      fireEvent.click(button)
      expect(screen.getByText('确认断开？')).toBeInTheDocument()
      expect(screen.getByText('确认断开云同步')).toBeInTheDocument()
      expect(screen.getByText('断开后此设备将停止与云端同步')).toBeInTheDocument()
      expect(screen.queryByText('后台补传')).not.toBeInTheDocument()
      expect(onTeardownSupabase).not.toHaveBeenCalled()

      fireEvent.click(button)
      expect(onTeardownSupabase).toHaveBeenCalledOnce()
    })

    it('should warn about pending uploads in the background sync row before disconnecting', () => {
      render(<CloudSyncSection {...mockConfiguredProps} hasPendingLocalChanges />)

      fireEvent.click(screen.getByLabelText('断开连接'))

      expect(screen.getByText('有本地变更等待上传')).toBeInTheDocument()
      expect(screen.getByText('断开后待传记录会被清除')).toBeInTheDocument()
      expect(screen.getByTestId('disconnect-warning-icon')).toBeInTheDocument()
    })

    it('cancels disconnect confirmation after 3 seconds', () => {
      vi.useFakeTimers()
      const onTeardownSupabase = vi.fn().mockResolvedValue({ ok: true })
      render(<CloudSyncSection {...mockConfiguredProps} onTeardownSupabase={onTeardownSupabase} />)
      const button = screen.getByLabelText('断开连接')
      fireEvent.click(button)
      act(() => {
        vi.advanceTimersByTime(3000)
      })
      fireEvent.click(button)

      expect(onTeardownSupabase).not.toHaveBeenCalled()
    })

    it('disables disconnect while cleanup is pending and keeps confirmation after failure', async () => {
      let resolveDisconnect!: (result: { ok: false; error: string }) => void
      const onTeardownSupabase = vi.fn(
        () =>
          new Promise<{ ok: false; error: string }>((resolve) => {
            resolveDisconnect = resolve
          }),
      )
      render(<CloudSyncSection {...mockConfiguredProps} onTeardownSupabase={onTeardownSupabase} />)
      const button = screen.getByLabelText('断开连接')

      fireEvent.click(button)
      fireEvent.click(button)

      expect(onTeardownSupabase).toHaveBeenCalledOnce()
      expect(button).toBeDisabled()
      expect(screen.getByText('正在清除待传记录')).toBeInTheDocument()

      await act(async () => {
        resolveDisconnect({ ok: false, error: '无法清除待传记录，请重试断开' })
      })

      expect(button).toBeEnabled()
      expect(screen.getByText('确认断开？')).toBeInTheDocument()
      fireEvent.click(button)
      expect(onTeardownSupabase).toHaveBeenCalledTimes(2)
    })

    it('should show error when syncError present', () => {
      render(<CloudSyncSection {...mockConfiguredProps} syncError="同步出错" />)
      expect(screen.getByText('同步出错')).toBeInTheDocument()
    })

    it.each([
      ['connecting', '连接中', '正在连接 Supabase'],
      ['syncing', '同步中', '正在更新云端数据'],
      ['error', '同步出错', '云同步出错'],
    ] as const)('should render %s status', (syncStatus, label, summary) => {
      render(<CloudSyncSection {...mockConfiguredProps} syncStatus={syncStatus} />)
      expect(screen.getByText(label)).toBeInTheDocument()
      expect(screen.getByText(summary)).toBeInTheDocument()
    })

    it.each([
      ['pending', '本地变更正在等待后台补传'],
      ['error', '后台补传失败，待传记录已保留，请手动同步'],
      ['conflict', '云端数据已变，本地改动已保留'],
      ['unsupported', '当前浏览器将在重新打开页面时继续同步'],
      ['blocked', '后台同步受阻，重新打开页面时继续同步'],
      ['capability-unknown', '暂时无法确认后台补传支持'],
      ['preserved-other-project', '已保留其他项目的待传记录'],
      ['preserved-pending', '已保留待传记录'],
    ] as const)('should render %s background sync status', (backgroundSyncStatus, summary) => {
      render(
        <CloudSyncSection {...mockConfiguredProps} backgroundSyncStatus={backgroundSyncStatus} />,
      )
      expect(screen.getByText(summary)).toBeInTheDocument()
    })

    it('should expose the patch SQL as a native disclosure button', () => {
      render(<CloudSyncSection {...mockConfiguredProps} backgroundSyncStatus="upgrade-required" />)
      expectDisclosure('执行补丁 SQL')
    })

    it('should keep patch SQL copying independent from disclosure state', () => {
      const writeText = vi.fn()
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText },
      })
      render(<CloudSyncSection {...mockConfiguredProps} backgroundSyncStatus="upgrade-required" />)

      const toggle = screen.getByRole('button', { name: '执行补丁 SQL' })
      const copyButton = screen.getByRole('button', { name: '复制补丁 SQL' })

      expect(toggle.contains(copyButton)).toBe(false)
      fireEvent.click(copyButton)

      expect(writeText).toHaveBeenCalledOnce()
      expect(toggle).toHaveAttribute('aria-expanded', 'false')
    })

    it('should keep the mobile patch card from scaling after it is tapped', () => {
      const { container } = render(
        <CloudSyncSection
          {...mockConfiguredProps}
          backgroundSyncStatus="upgrade-required"
          mobile
        />,
      )

      const patchToggle = screen.getByRole('button', { name: '后台同步数据库升级' })
      const mobileCards = container.querySelectorAll('.mobile-settings-surface')

      expect(mobileCards).toHaveLength(2)

      fireEvent.click(patchToggle)
      expect(patchToggle).toHaveAttribute('aria-expanded', 'true')
      const content = document.getElementById(patchToggle.getAttribute('aria-controls')!)
      expect(content).toHaveAttribute('aria-hidden', 'false')
      expect(content).not.toHaveAttribute('inert')
    })
  })
})
