import { useEffect, useState } from 'react'
import { Check, Copy, ShieldAlert, ShieldCheck } from 'lucide-react'
import { Modal } from '../common/Modal'
import type { HostKeyPromptRequest } from '../../../../preload/index'
import { bridgeOn } from '../../lib/bridge'
import { clsx } from '../../lib/format'
import { useT } from '../../lib/i18n'

/**
 * The trust-on-first-use question, and the changed-key question after it.
 *
 * This used to be an OS message box, which is the one dialog a first connection
 * always shows and the one that ignored the app's dark theme, type scale and
 * button order. The question now travels from main as data — which kind, which
 * fingerprints, whether a person is present — and this draws it with the same
 * modal, translation and fingerprint styling as the rest of the app.
 *
 * It is a QUEUE for the same reason the second-factor prompt is: a jump chain
 * asks once per hop, and restoring a session set can meet several unknown hosts
 * at once. Answering one must not discard the rest.
 */
export function HostKeyPrompt(): React.JSX.Element | null {
  const tr = useT()
  const [queue, setQueue] = useState<HostKeyPromptRequest[]>([])
  // The changed-key flow's second step: "replace" asks once more before it is
  // sent, because replacing trust is exactly the decision worth confirming.
  const [replacing, setReplacing] = useState(false)
  const [copied, setCopied] = useState(false)
  const request = queue[0] ?? null

  useEffect(
    () =>
      bridgeOn('ssh.onHostKeyPrompt', window.lanifshell?.ssh?.onHostKeyPrompt, (req) => {
        setQueue((q) => [...q, req])
      }),
    []
  )

  // A different question starts from the top again: a confirm left open for
  // the previous host must not arm the next one.
  useEffect(() => {
    setReplacing(false)
    setCopied(false)
  }, [request?.id])

  if (!request) return null

  const answer = (value: 'trust' | 'replace' | 'cancel'): void => {
    window.lanifshell?.ssh?.replyHostKey(request.promptId, value)
    setQueue((q) => q.slice(1))
  }

  const copy = (): void => {
    const text =
      request.kind === 'changed'
        ? `${request.id}\n${tr('panel.hostKey.trusted')}: ${request.trusted ?? '—'}\n${tr('panel.hostKey.presented')}: ${request.fingerprint}\n`
        : `${request.id}\n${request.fingerprint}\n`
    window.lanifshell?.clipboard.write(text)
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1500)
  }

  const changed = request.kind === 'changed'
  const revoked = request.kind === 'revoked'
  const recognised = request.kind === 'recognised'
  const backgroundChange = changed && !request.person

  const title = revoked
    ? tr('main.hostKey.revokedTitle')
    : changed
      ? tr('main.hostKey.changedTitle')
      : recognised
        ? tr('main.hostKey.confirmTitle')
        : tr('main.hostKey.unknownTitle')

  const message = revoked
    ? tr('main.hostKey.revokedMessage', { id: request.id })
    : changed
      ? tr('main.hostKey.changedMessage', { id: request.id })
      : recognised
        ? tr('main.hostKey.recognisedMessage', { id: request.id })
        : tr('main.hostKey.unknownMessage', { id: request.id })

  const body = revoked
    ? tr('panel.hostKey.revokedBody', { id: request.id })
    : changed
      ? backgroundChange
        ? tr('panel.hostKey.changedBodyBackground', { id: request.id })
        : tr('panel.hostKey.changedBody', { id: request.id })
      : recognised
        ? tr('panel.hostKey.recognisedBody', {
            host: request.resolvedHost ?? request.id
          })
        : request.kind === 'otherKey'
          ? tr('panel.hostKey.otherKeyBody')
          : request.kind === 'shared'
            ? tr('panel.hostKey.sharedBody')
            : tr('panel.hostKey.unknownBody', { id: request.id })

  const copyButton = (
    <button className="btn secondary size-28" onClick={copy}>
      {copied ? <Check size={14} /> : <Copy size={14} />}
      {copied ? tr('panel.hostKey.copied') : tr('main.hostKey.copyFingerprints')}
    </button>
  )

  // Step two of a replace: the warning, and the only button that actually
  // rewrites what this device trusts.
  if (changed && replacing) {
    return (
      <Modal
        title={tr('main.hostKey.replaceTitle')}
        subtitle={request.id}
        onClose={() => answer('cancel')}
        priority={10}
        confirm={{
          label: tr('main.hostKey.replaceAndConnect'),
          destructive: true,
          onClick: () => answer('replace')
        }}
      >
        <div className="hk-body">
          <div className="hk-banner danger">
            <ShieldAlert size={18} />
            <div>
              <p className="hk-message">
                {tr('main.hostKey.replaceMessage', { id: request.id })}
              </p>
              <p className="hk-detail">{tr('panel.hostKey.replaceBody')}</p>
            </div>
          </div>
          <div className="hk-fingerprints">
            <div className="hk-fp-row">
              <span className="hk-fp-label">{tr('panel.hostKey.presented')}</span>
              <code className="hk-fp mono selectable">{request.fingerprint}</code>
            </div>
          </div>
        </div>
      </Modal>
    )
  }

  return (
    <Modal
      title={title}
      subtitle={request.id}
      onClose={() => answer('cancel')}
      priority={10}
      // An unrecognised key is the one case where a reflexive Enter must refuse,
      // not trust. OpenSSH already knows the recognised one, so that dialog can
      // offer its commit first.
      focusCancel={!recognised}
      footer={revoked ? undefined : copyButton}
      cancelLabel={revoked || backgroundChange ? null : undefined}
      confirm={
        revoked || backgroundChange
          ? { label: tr('common.ok'), onClick: () => answer('cancel') }
          : changed
            ? { label: tr('main.hostKey.replaceTrustedKey'), onClick: () => setReplacing(true) }
            : { label: tr('main.hostKey.trustAndConnect'), onClick: () => answer('trust') }
      }
    >
      <div className="hk-body">
        <div
          className={clsx(
            'hk-banner',
            revoked && 'danger',
            !revoked && !recognised && 'warn'
          )}
        >
          {revoked || changed || !recognised ? (
            <ShieldAlert size={18} />
          ) : (
            <ShieldCheck size={18} />
          )}
          <div>
            <p className="hk-message">{message}</p>
            <p className="hk-detail">{body}</p>
          </div>
        </div>

        {!revoked && (
          <div className="hk-fingerprints">
            {changed && (
              <div className="hk-fp-row">
                <span className="hk-fp-label">{tr('panel.hostKey.trusted')}</span>
                <code className="hk-fp mono selectable">{request.trusted ?? '—'}</code>
              </div>
            )}
            <div className="hk-fp-row">
              <span className="hk-fp-label">
                {changed
                  ? tr('panel.hostKey.presented')
                  : tr('panel.hostKey.fingerprint')}
              </span>
              <code className="hk-fp mono selectable">{request.fingerprint}</code>
            </div>
          </div>
        )}

        {changed && request.person && (
          <div className="hk-compare">
            <span className="faint">{tr('panel.hostKey.compareHint')}</span>
            <code className="mono selectable">
              ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
            </code>
          </div>
        )}
      </div>
    </Modal>
  )
}
