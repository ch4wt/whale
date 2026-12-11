import { create } from 'zustand'

export type PendingMessageJump = {
  conversationId: string
  messageId: string
  token: number
}

type MessageJumpState = {
  target: PendingMessageJump | null
}

let jumpSequence = 0

export const useMessageJump = create<MessageJumpState>(() => ({
  target: null,
}))

export const requestMessageJump = (conversationId: string, messageId: string): number => {
  const token = ++jumpSequence
  useMessageJump.setState({ target: { conversationId, messageId, token } })
  return token
}

export const consumeMessageJump = (token: number): void => {
  const current = useMessageJump.getState().target
  if (current && current.token === token) {
    useMessageJump.setState({ target: null })
  }
}

export const clearPendingMessageJump = (conversationId?: string): void => {
  const current = useMessageJump.getState().target
  if (!current) {
    return
  }
  if (conversationId === undefined || current.conversationId === conversationId) {
    useMessageJump.setState({ target: null })
  }
}
