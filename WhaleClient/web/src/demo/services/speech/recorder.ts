/**
 * 录音并编码为 ASR 接受的 WAV（单声道、16-bit PCM、16kHz）。
 *
 * 优先以 16kHz 创建 AudioContext；若浏览器忽略采样率参数或在创建源节点时因采样率不一致报错，
 * 自动回退到硬件默认采样率并在编码前线性重采样到 16kHz，确保跨浏览器音高正确且不超 8 MiB。
 */
export const SAMPLE_RATE = 16000
/** ASR 单次时长上限 120 秒 */
export const MAX_SECONDS = 120
/** ASR 单次文件体积上限 8 MiB */
export const MAX_BYTES = 8 * 1024 * 1024

const BUFFER_SIZE = 4096
const WAV_HEADER_BYTES = 44
const MAX_WAV_SAMPLES = Math.min(
  MAX_SECONDS * SAMPLE_RATE,
  Math.floor((MAX_BYTES - WAV_HEADER_BYTES) / 2)
)

type AudioContextCtor = new (options?: AudioContextOptions) => AudioContext

const getAudioContextCtor = (): AudioContextCtor | null => {
  const scope = globalThis as typeof globalThis & {
    AudioContext?: AudioContextCtor
    webkitAudioContext?: AudioContextCtor
  }
  return scope.AudioContext ?? scope.webkitAudioContext ?? null
}

/** 浏览器是否具备麦克风录音所需 API（getUserMedia + AudioContext） */
export const isRecordingSupported = (): boolean =>
  typeof navigator !== 'undefined' &&
  typeof navigator.mediaDevices?.getUserMedia === 'function' &&
  getAudioContextCtor() !== null

const createAudioContext = (preferTargetRate: boolean): AudioContext => {
  const Ctor = getAudioContextCtor()
  if (!Ctor) {
    throw new TypeError('AudioContext is not supported')
  }
  if (preferTargetRate) {
    try {
      return new Ctor({ sampleRate: SAMPLE_RATE })
    } catch {
      // 部分浏览器/设备不支持自定义采样率，回退到默认采样率并重采样
    }
  }
  return new Ctor()
}

/**
 * 在用户点击手势内同步预创建并唤醒 AudioContext，避免 iOS Safari 在 await getUserMedia 后丢失手势授权。
 */
export const prepareAudioContext = (): AudioContext | null => {
  if (!getAudioContextCtor()) {
    return null
  }
  try {
    const context = createAudioContext(true)
    if (context.state === 'suspended') {
      void context.resume().catch(() => {})
    }
    return context
  } catch {
    return null
  }
}

const isErrorWithName = (error: unknown, name: string): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'name' in error &&
  (error as { name?: unknown }).name === name

const acquireMicrophoneStream = async (): Promise<MediaStream> => {
  if (typeof navigator === 'undefined' || typeof navigator.mediaDevices?.getUserMedia !== 'function') {
    throw new TypeError('MediaDevices.getUserMedia is not supported')
  }
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    })
  } catch (error) {
    if (isErrorWithName(error, 'OverconstrainedError')) {
      return navigator.mediaDevices.getUserMedia({ audio: true })
    }
    throw error
  }
}

export type Recording = {
  /** 停止录音并返回 WAV；没有采到声音时返回 null */
  stop: () => Promise<Blob | null>
  /** 放弃录音，释放麦克风 */
  cancel: () => void
  /** 频谱分析节点，只读 */
  analyser: AnalyserNode
}

export type StartRecordingOptions = {
  /** 到达 120 秒上限时回调，由调用方触发结束与转写 */
  onLimit: () => void
  /** 麦克风轨道意外结束（拔出设备、收回权限、来电中断等）时回调 */
  onInterrupted?: () => void
  /** 在点击手势内预先创建的 AudioContext */
  context?: AudioContext | null
  /** 若调用方在等待授权或恢复期间已取消，立即停止音轨并中止初始化，避免手势外重建/卡住 AudioContext */
  isCancelled?: () => boolean
}

/** 开始录音；到达时长上限时调用 onLimit，麦克风轨道意外中断时调用 onInterrupted */
export const startRecording = async (
  options: StartRecordingOptions | (() => void)
): Promise<Recording> => {
  const { onLimit, onInterrupted, context: preparedContext, isCancelled } =
    typeof options === 'function' ? { onLimit: options } : options

  let context: AudioContext | undefined = preparedContext ?? undefined
  let stream: MediaStream | undefined
  let source: MediaStreamAudioSourceNode | undefined
  let processor: ScriptProcessorNode | undefined
  let analyser: AnalyserNode | undefined
  let released = false

  const handleTrackEnded = () => {
    if (released) {
      return
    }
    onInterrupted?.()
  }

  const release = () => {
    if (released) {
      return
    }
    released = true
    if (processor) {
      processor.onaudioprocess = null
    }
    // 初始化可能只完成了一部分；单个节点断开失败也不能阻止麦克风释放。
    for (const node of [processor, analyser, source]) {
      try {
        node?.disconnect()
      } catch {
        // 继续释放其余资源。
      }
    }
    if (stream) {
      for (const track of stream.getTracks()) {
        track.removeEventListener?.('ended', handleTrackEnded)
        track.stop()
      }
    }
    void context?.close().catch(() => {})
  }

  const abortIfCancelled = () => {
    if (isCancelled?.()) {
      throw new DOMException('Recording cancelled', 'AbortError')
    }
  }

  try {
    abortIfCancelled()
    stream = await acquireMicrophoneStream()
    abortIfCancelled()
    if (!context || context.state === 'closed') {
      context = createAudioContext(true)
    }
    try {
      source = context.createMediaStreamSource(stream)
    } catch (error) {
      // Firefox 等在 AudioContext 采样率与麦克风流不一致时会抛出 NotSupportedError，回退到默认采样率
      if (!isErrorWithName(error, 'NotSupportedError')) {
        throw error
      }
      const previous = context
      context = createAudioContext(false)
      void previous.close().catch(() => {})
      source = context.createMediaStreamSource(stream)
    }

    const inputSampleRate = context.sampleRate > 0 ? context.sampleRate : SAMPLE_RATE
    const maxInputSamples = Math.ceil(MAX_SECONDS * inputSampleRate)

    processor = context.createScriptProcessor(BUFFER_SIZE, 1, 1)
    // 频谱分析用：串在录音链路中间（原样透传），WebKit 不会处理未连到输出的分析节点
    analyser = context.createAnalyser()
    analyser.fftSize = 512
    analyser.smoothingTimeConstant = 0.2
    const chunks: Float32Array[] = []
    let length = 0
    let limited = false
    processor.onaudioprocess = (event) => {
      if (limited) {
        return
      }
      const channelData = event.inputBuffer.getChannelData(0)
      if (channelData.length === 0) {
        return
      }
      chunks.push(new Float32Array(channelData))
      length += channelData.length
      if (length >= maxInputSamples) {
        limited = true
        onLimit()
      }
    }
    source.connect(analyser)
    analyser.connect(processor)
    // ScriptProcessorNode 只有连到输出才会持续回调；输出缓冲保持静音
    processor.connect(context.destination)

    abortIfCancelled()
    // 在 await getUserMedia 之后可能处于 suspended，显式 await resume 确保音频链路进入 running
    if (context.state === 'suspended') {
      await context.resume()
    }
    abortIfCancelled()

    const audioTracks = stream.getAudioTracks ? stream.getAudioTracks() : stream.getTracks()
    for (const track of audioTracks) {
      track.addEventListener?.('ended', handleTrackEnded)
    }

    return {
      stop: async () => {
        release()
        return length === 0 ? null : encodeWav(chunks, length, inputSampleRate)
      },
      cancel: release,
      analyser,
    }
  } catch (error) {
    release()
    throw error
  }
}

/** 将多段单声道 Float32 PCM 按线性插值重采样到目标采样率（默认 16kHz），并限制最大样本数 */
export const resampleLinear = (
  chunks: readonly Float32Array[],
  totalLength: number,
  inputSampleRate: number,
  targetSampleRate = SAMPLE_RATE,
  maxOutputSamples = MAX_WAV_SAMPLES
): Float32Array => {
  if (totalLength <= 0 || chunks.length === 0) {
    return new Float32Array(0)
  }
  const safeInputRate = inputSampleRate > 0 ? inputSampleRate : targetSampleRate
  const merged = new Float32Array(totalLength)
  let offset = 0
  for (const chunk of chunks) {
    const remaining = totalLength - offset
    if (remaining <= 0) {
      break
    }
    if (chunk.length <= remaining) {
      merged.set(chunk, offset)
      offset += chunk.length
    } else {
      merged.set(chunk.subarray(0, remaining), offset)
      offset += remaining
    }
  }
  const actualLength = offset
  if (actualLength === 0) {
    return new Float32Array(0)
  }
  if (safeInputRate === targetSampleRate) {
    return merged.subarray(0, Math.min(actualLength, maxOutputSamples))
  }

  const ratio = safeInputRate / targetSampleRate
  const outputLength = Math.min(maxOutputSamples, Math.max(1, Math.floor(actualLength / ratio)))
  const output = new Float32Array(outputLength)
  const lastIndex = actualLength - 1
  for (let i = 0; i < outputLength; i++) {
    const position = i * ratio
    const index = Math.floor(position)
    const nextIndex = Math.min(index + 1, lastIndex)
    const fraction = position - index
    output[i] = merged[index] + (merged[nextIndex] - merged[index]) * fraction
  }
  return output
}

/** 将采集到的 PCM 块编码为 16kHz 单声道 16-bit PCM WAV，并强制体积不超过 8 MiB */
export const encodeWav = (
  chunks: readonly Float32Array[],
  totalLength: number,
  inputSampleRate = SAMPLE_RATE
): Blob => {
  const pcm = resampleLinear(chunks, totalLength, inputSampleRate, SAMPLE_RATE, MAX_WAV_SAMPLES)
  const samples = pcm.length
  const buffer = new ArrayBuffer(WAV_HEADER_BYTES + samples * 2)
  const view = new DataView(buffer)
  const writeString = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) {
      view.setUint8(offset + i, text.charCodeAt(i))
    }
  }
  writeString(0, 'RIFF')
  view.setUint32(4, 36 + samples * 2, true)
  writeString(8, 'WAVE')
  writeString(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true) // 单声道
  view.setUint32(24, SAMPLE_RATE, true)
  view.setUint32(28, SAMPLE_RATE * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeString(36, 'data')
  view.setUint32(40, samples * 2, true)
  let offset = WAV_HEADER_BYTES
  for (let i = 0; i < samples; i++) {
    const sample = Math.max(-1, Math.min(1, pcm[i]))
    view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true)
    offset += 2
  }
  return new Blob([buffer], { type: 'audio/wav' })
}
