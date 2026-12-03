import { useEffect, useState } from 'react'
import { Fingerprint, LockOpen } from 'lucide-react'
import { Field, Modal } from '../common/Modal'
import { useVault } from '../../store/vault'
import { useVaultPrompt } from '../../store/vaultPrompt'
import { useT } from '../../lib/i18n'

/**
 * The vault unlock prompt, restored as a standalone dialog.
 *
 * `withVaultUnlock` (and every screen that uses `UnlockVaultButton`) asks
 * `useVaultPrompt.request(...)` for the vault to be opened and waits for the
 * answer. The lean build removed the old Vault page — including the dialog
 * that answered those requests — while leaving every caller in place, so a
 * connection whose credential lives in the vault waited on a promise nothing
 * could ever resolve: the session sat at "Connecting…" forever, and the
 * unlock button did nothing at all.
 *
 * This is the smallest dialog that answers the question the app is already
 * asking: master password, plus biometrics when the platform offers them.
 * It is mounted once from App, above the scrims of ordinary dialogs and below
 * the SSH prompt, which is the one thing that is genuinely on a deadline.
 */
export function VaultUnlockDialog(): React.JSX.Element | null {
  const t = useT()
  const open = useVaultPrompt((s) => s.open)
  const reason = useVaultPrompt((s) => s.reason)
  const finish = useVaultPrompt((s) => s.finish)

  const unlock = useVault((s) => s.unlock)
  const unlockWithBiometrics = useVault((s) => s.unlockWithBiometrics)
  const refreshBiometrics = useVault((s) => s.refreshBiometrics)
  const clearError = useVault((s) => s.clearError)
  const busy = useVault((s) => s.busy)
  const error = useVault((s) => s.error)
  const bioAvailable = useVault((s) => s.bioAvailable)
  const bioEnabled = useVault((s) => s.bioEnabled)
  const bioKind = useVault((s) => s.bioKind)
  const bioReason = useVault((s) => s.bioReason)

  const [password, setPassword] = useState('')

  useEffect(() => {
    if (!open) return
    setPassword('')
    clearError()
    // Re-read rather than trusting a flag cached minutes ago: whether Touch ID
    // can be offered changes with the lid and the lock screen.
    void refreshBiometrics()
    // The store actions are stable; re-running on every render would clear a
    // password the user is midway through typing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  if (!open) return null

  const cancel = (): void => finish(false)

  const submit = async (): Promise<void> => {
    if (busy || password.length === 0) return
    if (await unlock(password)) {
      setPassword('')
      finish(true)
    }
  }

  const bio = async (): Promise<void> => {
    if (busy) return
    if (await unlockWithBiometrics()) finish(true)
  }

  const method = bioKind === 'touch-id' ? 'Touch ID' : t('vault.gate.biometrics')

  return (
    <Modal
      title={t('vault.gate.lockedTitle')}
      subtitle={reason || undefined}
      onClose={cancel}
      // Above ordinary dialogs, below the SSH prompt (priority 10), which is
      // the only thing with a server waiting on a timer.
      priority={5}
      cancelLabel={t('common.cancel')}
      confirm={{
        label: t('vault.gate.unlockButton'),
        onClick: () => void submit(),
        disabled: busy || password.length === 0
      }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <p className="muted" style={{ margin: 0, fontSize: 12, lineHeight: 1.5 }}>
          {t('vault.gate.lockedBody')}
        </p>

        {bioEnabled && bioAvailable && (
          <button className="btn" onClick={() => void bio()} disabled={busy}>
            <Fingerprint size={14} /> {t('vault.gate.unlockWith', { method })}
          </button>
        )}
        {bioEnabled && !bioAvailable && bioReason && (
          <p className="faint" style={{ margin: 0, fontSize: 11, lineHeight: 1.5 }}>
            {t('vault.gate.bioBlocked', { reason: bioReason })}
          </p>
        )}

        <Field label={t('vault.gate.password')} error={error}>
          <input
            className="input"
            type="password"
            autoFocus
            value={password}
            disabled={busy}
            onChange={(e) => setPassword(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void submit()
            }}
          />
        </Field>

        {error && (
          <p className="faint" style={{ margin: 0, fontSize: 11, lineHeight: 1.5 }}>
            {t('vault.gate.wrongPasswordHint')}
          </p>
        )}
        <p className="faint" style={{ margin: 0, fontSize: 11, lineHeight: 1.5 }}>
          <LockOpen size={11} style={{ verticalAlign: -1, marginRight: 4 }} />
          {t('vault.unlock.cancelNote')}
        </p>
      </div>
    </Modal>
  )
}
