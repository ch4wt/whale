import { describeReply } from '../../services/chat/describe.js'
import { buildReplyView, getTotalThinkingSeconds } from '../../services/chat/view.js'
import type { AssistantMessage, Message } from '../../services/chat/types.js'
import type {
  ConversationTurn,
  ExportAssistantPart,
  ExportTurnData,
} from './types.js'

/**
 * 将可见消息流按「用户提问 + 对应的 AI 回复」分组为对话组（Turn / Pair）。
 * 若存在孤立的用户消息或孤立的助手消息，则单独成组。
 */
export const groupMessagesIntoTurns = (messages: readonly Message[]): ConversationTurn[] => {
  const turns: ConversationTurn[] = []
  let index = 0

  for (let i = 0; i < messages.length; i++) {
    const current = messages[i]
    if (current.role === 'user') {
      const next = messages[i + 1]
      if (next && next.role === 'assistant') {
        turns.push({
          id: `${current.id}::${next.id}`,
          index: index++,
          user: current,
          assistant: next,
        })
        i += 1
      } else {
        turns.push({
          id: current.id,
          index: index++,
          user: current,
        })
      }
    } else {
      turns.push({
        id: current.id,
        index: index++,
        assistant: current,
      })
    }
  }

  return turns
}

const extractAssistantPart = (message: AssistantMessage): ExportAssistantPart => {
  const refused = message.stopReason === 'refusal'
  const view = buildReplyView(message, false)
  const notice = describeReply(message)

  const thinkingChunks: string[] = []
  if (!refused) {
    for (const step of view.steps) {
      if (step.type === 'thinking') {
        const text = step.blocks
          .map((block) => block.thinking)
          .join('')
          .trim()
        if (text) {
          thinkingChunks.push(text)
        }
      }
    }
  }

  const thinkingText = thinkingChunks.join('\n\n')
  const thinkingDurationSeconds =
    !refused && thinkingText ? getTotalThinkingSeconds(view.steps, message.createdAt) : null

  const answerMarkdownParts: string[] = []
  const answerTextParts: string[] = []

  if (!refused && view.answer) {
    answerMarkdownParts.push(view.answer.markdown)
    answerTextParts.push(view.answer.text)
  }

  if (notice?.presentation === 'response' && notice.text) {
    answerMarkdownParts.push(notice.text)
    answerTextParts.push(notice.text)
  } else if (!answerMarkdownParts.length && notice?.text) {
    answerMarkdownParts.push(notice.text)
    answerTextParts.push(notice.text)
  }

  const sources = refused
    ? []
    : view.sources.map((source) => ({
        index: source.index,
        title: source.title,
        url: source.url,
        siteName: source.siteName,
      }))

  return {
    thinkingText,
    thinkingDurationSeconds,
    answerMarkdown: answerMarkdownParts.join('\n\n'),
    answerText: answerTextParts.join('\n\n'),
    sources,
    createdAt: message.createdAt,
    model: message.model,
  }
}

export const extractTurnData = (turn: ConversationTurn): ExportTurnData => {
  const createdAt = turn.user?.createdAt ?? turn.assistant?.createdAt ?? Date.now()
  return {
    id: turn.id,
    index: turn.index,
    createdAt,
    ...(turn.user
      ? {
          user: {
            text: turn.user.content,
            attachments: turn.user.files.map((file) => ({
              id: file.id,
              name: file.name,
              size: file.size,
              isImage: file.isImage,
              mimeType: file.mimeType,
            })),
            createdAt: turn.user.createdAt,
          },
        }
      : {}),
    ...(turn.assistant
      ? {
          assistant: extractAssistantPart(turn.assistant),
        }
      : {}),
  }
}
