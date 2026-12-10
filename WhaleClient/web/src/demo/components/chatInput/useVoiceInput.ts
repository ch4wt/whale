import { useCallback, useEffect, useRef, useState } from 'react'
import type { TranslationMessage } from '../../i18n/index.js'
import { ApiError } from '../../services/api/client.js'
import { classifyApiError } from '../../services/api/errors.js'
import { transcribe } from '../../services/api/speech.js'
import {
  isRecordingSupported,
  prepareAudioContext,
  startRecording,
  type Recording,
} from '../../services/speech/recorder.js'
import { useSettings } from '../../services/settings.js'
import { showToast } from '../base/toastState.js'

export type VoiceInputStatus = 'idle' | 'starting' | 'recording' | 'transcribing'
export type VoiceUnavailableReason = 'insecure' | 'unsupported'

/**
 * 区分非安全上下文（非 HTTPS/localhost）与浏览器缺少录音 API，便于给出准确提示。
 */
export const getVoiceUnavailableReason = (): VoiceUnavailableReason | null => {
  if (typeof window !== 'undefined' && !window.isSecureContext) {
    return 'insecure'
  }
  if (!isRecordingSupported()) {
    return 'unsupported'
  }
  return null
}

const getErrorName = (error: unknown): string | undefined =>
  typeof error === 'object' && error !== null && 'name' in error && typeof error.name === 'string'
    ? error.name
    : undefined

export const describeRecordingError = (error: unknown): TranslationMessage => {
  const name = getErrorName(error)
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return { key: 'voiceInputPermissionDenied' }
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    return { key: 'voiceInputNoDevice' }
  }
  if (name === 'NotReadableError' || name === 'AbortError') {
    return { key: 'voiceInputDeviceBusy' }
  }
  if (error instanceof TypeError) {
    return { key: 'voiceInputUnsupported' }
  }
  return { key: 'voiceInputFailed' }
}

export const describeTranscribeError = (error: unknown): TranslationMessage => {
  if (error instanceof ApiError && (error.status === 404 || error.status === 503)) {
    return { key: 'voiceInputUnavailable' }
  }
  switch (classifyApiError(error)) {
    case 'unauthorized':
      return { key: 'apiKeyInvalidRetry' }
    case 'insufficientBalance':
      return { key: 'insufficientBalance' }
    case 'tooLarge':
      return { key: 'voiceInputTooLong' }
    case 'rateLimited':
      return { key: 'rateLimited' }
    case 'network':
      return { key: 'commonNetworkErrorToast' }
    default:
      return { key: 'voiceInputFailed' }
  }
}

/**
 * 语音输入（oneshot）：点击开始录音，再次点击结束并转写，结果交给 onText 填入输入框。
 * 授权中或转写中再次点击取消。录满 120 秒自动结束。
 */
export const useVoiceInput = (onText: (text: string) => void) => {
  const unavailableReason = getVoiceUnavailableReason()
  const available = unavailableReason === null
  const [status, setStatus] = useState<VoiceInputStatus>('idle')
  /** 本次录音已录秒数，只在录音正式开始后递增 */
  const [seconds, setSeconds] = useState(0)
  const recordingRef = useRef<Recording | null>(null)
  const pendingContextRef = useRef<AudioContext | null>(null)
  const controllerRef = useRef<AbortController | null>(null)
  const operationRef = useRef(0)
  const onTextRef = useRef(onText)
  onTextRef.current = onText

  const closePendingContext = useCallback(() => {
    const pending = pendingContextRef.current
    pendingContextRef.current = null
    if (pending && pending.state !== 'closed') {
      void pending.close().catch(() => {})
    }
  }, [])

  const cancelOperation = useCallback(() => {
    operationRef.current++
    closePendingContext()
    recordingRef.current?.cancel()
    recordingRef.current = null
    controllerRef.current?.abort()
    controllerRef.current = null
  }, [closePendingContext])

  const cancel = useCallback(() => {
    cancelOperation()
    setStatus('idle')
  }, [cancelOperation])

  const finish = useCallback(async () => {
    const recording = recordingRef.current
    if (!recording) {
      // 仍在等待麦克风授权时也允许取消；迟到的录音对象会立即释放。
      cancel()
      return
    }
    const operation = operationRef.current
    recordingRef.current = null
    let controller: AbortController | null = null
    try {
      let audio: Blob | null
      try {
        audio = await recording.stop()
      } finally {
        recording.cancel()
      }
      if (operationRef.current !== operation) {
        return
      }
      if (!audio) {
        showToast({ key: 'voiceInputEmpty' })
        return
      }
      controller = new AbortController()
      controllerRef.current = controller
      setStatus('transcribing')
      const text = await transcribe(useSettings.getState().apiKey ?? '', audio, controller.signal)
      if (controller.signal.aborted || operationRef.current !== operation) {
        return
      }
      if (text.trim()) {
        onTextRef.current(text.trim())
      } else {
        showToast({ key: 'voiceInputEmpty' })
      }
    } catch (error) {
      if (operationRef.current === operation && !controller?.signal.aborted) {
        console.warn('[voice] transcribe failed:', error)
        showToast(describeTranscribeError(error))
      }
    } finally {
      if (operationRef.current === operation) {
        controllerRef.current = null
        setStatus('idle')
      }
    }
  }, [cancel])

  const toggle = useCallback(async () => {
    const reason = getVoiceUnavailableReason()
    if (reason === 'insecure') {
      showToast({ key: 'voiceInputRequiresHttps' })
      return
    }
    if (reason === 'unsupported') {
      showToast({ key: 'voiceInputUnsupported' })
      return
    }
    if (status === 'recording') {
      await finish()
      return
    }
    if (status === 'starting' || status === 'transcribing') {
      cancel()
      return
    }
    const operation = ++operationRef.current
    const preparedContext = prepareAudioContext()
    pendingContextRef.current = preparedContext
    setStatus('starting')
    try {
      const recording = await startRecording({
        context: preparedContext,
        isCancelled: () => operationRef.current !== operation,
        onLimit: () => {
          if (operationRef.current === operation && recordingRef.current) {
            showToast({ key: 'voiceInputLimitReached' })
            void finish()
          }
        },
        onInterrupted: () => {
          if (operationRef.current === operation && recordingRef.current) {
            void finish()
          }
        },
      })
      if (pendingContextRef.current === preparedContext) {
        pendingContextRef.current = null
      }
      if (operationRef.current !== operation) {
        recording.cancel()
        return
      }
      recordingRef.current = recording
      setStatus('recording')
    } catch (error) {
      if (pendingContextRef.current === preparedContext) {
        pendingContextRef.current = null
      }
      if (preparedContext && preparedContext.state !== 'closed') {
        void preparedContext.close().catch(() => {})
      }
      if (operationRef.current === operation) {
        setStatus('idle')
        showToast(describeRecordingError(error))
      }
    }
  }, [status, finish, cancel])

  useEffect(() => {
    if (status !== 'recording') {
      return
    }
    const startedAt = Date.now()
    setSeconds(0)
    // 半秒刷新一次，让显示的秒数与实际录音时长保持一致
    const timer = setInterval(() => {
      setSeconds(Math.floor((Date.now() - startedAt) / 1000))
    }, 500)
    return () => clearInterval(timer)
  }, [status])

  useEffect(() => cancelOperation, [cancelOperation])

  /** 当前录音的频谱分析节点，未录音时为 null */
  const getAnalyser = useCallback(() => recordingRef.current?.analyser ?? null, [])

  return {
    status,
    seconds,
    getAnalyser,
    toggle,
    cancel,
    available,
    unavailableReason,
  }
}
