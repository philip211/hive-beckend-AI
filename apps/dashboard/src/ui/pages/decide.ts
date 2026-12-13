import { useConsole } from '../../state/console'
import { useHiveStore } from '../../state/hiveStore'

/**
 * A person's decision on a plan or a storage change, sent to the hive (protocol 1.5). The result comes
 * back in the hive's own state, so the card leaves «Ждут решения» only when the hive has really decided.
 * A stream that takes no commands says so instead of pretending.
 */
export const useDecide = () => {
  const control = useHiveStore((state) => state.control)
  const notify = useConsole((state) => state.notify)
  const send = (subject: 'plan' | 'storage', id: string, decision: 'approve' | 'reject') => {
    if (!control) {
      notify({ tone: 'warn', text: 'Этот поток не принимает решений из консоли: решите в CLI улья или подключитесь к своему улью.' })
      return
    }
    control({ type: 'decide', subject, id, decision })
    if (decision === 'reject') notify({ tone: 'info', text: 'Отклонение отправлено улью' })
  }
  return {
    plan: (id: string, decision: 'approve' | 'reject') => send('plan', id, decision),
    storage: (id: string, decision: 'approve' | 'reject') => send('storage', id, decision),
  }
}
