import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import {
  MAX_BYTES,
  MAX_SECONDS,
  SAMPLE_RATE,
  encodeWav,
  isRecordingSupported,
  prepareAudioContext,
  resampleLinear,
  startRecording,
} from '../recorder.js'
import { en } from '../../../i18n/en.js'
import { zh } from '../../../i18n/zh.js'

// rspack 构建期 DefinePlugin 注入的常量，单测环境补空串即可
;(globalThis as { __API_ORIGIN__?: string }).__API_ORIGIN__ ??= ''

const { ApiError } = await import('../../api/client.js')
const { synthesize } = await import('../../api/speech.js')
const {
  describeReadAloudError,
  stopReadAloud,
  toggleReadAloud,
  useReadAloud,
} = await import('../readAloud.js')
const {
  describeRecordingError,
  describeTranscribeError,
  getVoiceUnavailableReason,
} = await import('../../../components/chatInput/useVoiceInput.js')

const originalGlobals = {
  window: globalThis.window,
  navigator: globalThis.navigator,
  fetch: globalThis.fetch,
  AudioContext: globalThis.AudioContext,
  webkitAudioContext: (globalThis as { webkitAudioContext?: unknown }).webkitAudioContext,
}

const restoreGlobals = () => {
  Object.defineProperty(globalThis, 'window', {
    value: originalGlobals.window,
    configurable: true,
    writable: true,
  })
  Object.defineProperty(globalThis, 'navigator', {
    value: originalGlobals.navigator,
    configurable: true,
    writable: true,
  })
  Object.defineProperty(globalThis, 'fetch', {
    value: originalGlobals.fetch,
    configurable: true,
    writable: true,
  })
  Object.defineProperty(globalThis, 'AudioContext', {
    value: originalGlobals.AudioContext,
    configurable: true,
    writable: true,
  })
  Object.defineProperty(globalThis, 'webkitAudioContext', {
    value: originalGlobals.webkitAudioContext,
    configurable: true,
    writable: true,
  })
}

afterEach(restoreGlobals)

const setGlobal = (key: string, value: unknown) => {
  Object.defineProperty(globalThis, key, {
    value,
    configurable: true,
    writable: true,
  })
}

class FakeTrack {
  stopped = false
  private readonly listeners = new Map<string, Set<() => void>>()

  addEventListener(type: string, listener: () => void) {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: () => void) {
    this.listeners.get(type)?.delete(listener)
  }

  stop() {
    this.stopped = true
  }

  emitEnded() {
    for (const listener of this.listeners.get('ended') ?? []) {
      listener()
    }
  }
}

class FakeStream {
  constructor(readonly track: FakeTrack) {}
  getTracks() {
    return [this.track]
  }
  getAudioTracks() {
    return [this.track]
  }
}

class FakeProcessor {
  onaudioprocess: ((event: { inputBuffer: { getChannelData: (channel: number) => Float32Array } }) => void) | null =
    null
  disconnected = false
  connectedTo: unknown = null

  connect(target: unknown) {
    this.connectedTo = target
  }

  disconnect() {
    this.disconnected = true
  }

  emit(samples: Float32Array) {
    this.onaudioprocess?.({
      inputBuffer: {
        getChannelData: () => samples,
      },
    })
  }
}

class FakeNode {
  disconnected = false
  connectedTo: unknown = null
  fftSize = 0
  smoothingTimeConstant = 0

  connect(target: unknown) {
    this.connectedTo = target
  }

  disconnect() {
    this.disconnected = true
  }
}

class FakeAudioContext {
  state: AudioContextState
  readonly sampleRate: number
  readonly destination = {} as AudioDestinationNode
  resumeCalls = 0
  closeCalls = 0
  processor = new FakeProcessor()
  analyser = new FakeNode()
  source = new FakeNode()

  constructor(
    sampleRate: number,
    initialState: AudioContextState = 'running',
    private readonly failCreateSource = false
  ) {
    this.sampleRate = sampleRate
    this.state = initialState
  }

  createMediaStreamSource() {
    if (this.failCreateSource) {
      throw new DOMException('sample rate mismatch', 'NotSupportedError')
    }
    return this.source as unknown as MediaStreamAudioSourceNode
  }

  createScriptProcessor() {
    return this.processor as unknown as ScriptProcessorNode
  }

  createAnalyser() {
    return this.analyser as unknown as AnalyserNode
  }

  async resume() {
    this.resumeCalls++
    this.state = 'running'
  }

  async close() {
    this.closeCalls++
    this.state = 'closed'
  }
}

const readWavHeader = async (blob: Blob) => {
  const view = new DataView(await blob.arrayBuffer())
  const ascii = (offset: number, length: number) =>
    String.fromCharCode(...new Uint8Array(view.buffer, offset, length))
  return {
    riff: ascii(0, 4),
    riffSize: view.getUint32(4, true),
    wave: ascii(8, 4),
    fmt: ascii(12, 4),
    audioFormat: view.getUint16(20, true),
    channels: view.getUint16(22, true),
    sampleRate: view.getUint32(24, true),
    byteRate: view.getUint32(28, true),
    blockAlign: view.getUint16(32, true),
    bitsPerSample: view.getUint16(34, true),
    data: ascii(36, 4),
    dataSize: view.getUint32(40, true),
    totalBytes: view.byteLength,
  }
}

test('resampleLinear and encodeWav downsample 48kHz PCM cleanly to 16kHz mono WAV within 8 MiB', async () => {
  // 48kHz 1 second ramp -> 16kHz 1 second (16,000 samples)
  const chunkA = new Float32Array(24000)
  const chunkB = new Float32Array(24000)
  for (let i = 0; i < 24000; i++) {
    chunkA[i] = i / 48000
    chunkB[i] = (i + 24000) / 48000
  }

  const resampled = resampleLinear([chunkA, chunkB], 48000, 48000, SAMPLE_RATE)
  assert.equal(resampled.length, SAMPLE_RATE)
  assert.ok(Math.abs(resampled[0] - 0) < 1e-6)
  assert.ok(Math.abs(resampled[8000] - 0.5) < 1e-3)

  const wav = encodeWav([chunkA, chunkB], 48000, 48000)
  assert.equal(wav.type, 'audio/wav')
  const header = await readWavHeader(wav)
  assert.equal(header.riff, 'RIFF')
  assert.equal(header.wave, 'WAVE')
  assert.equal(header.audioFormat, 1)
  assert.equal(header.channels, 1)
  assert.equal(header.sampleRate, SAMPLE_RATE)
  assert.equal(header.bitsPerSample, 16)
  assert.equal(header.dataSize, SAMPLE_RATE * 2)
  assert.equal(header.totalBytes, 44 + SAMPLE_RATE * 2)

  // Over-limit input (> 120s) is capped at MAX_SECONDS * SAMPLE_RATE and <= MAX_BYTES
  const oversized = new Float32Array((MAX_SECONDS + 10) * SAMPLE_RATE)
  const capped = encodeWav([oversized], oversized.length, SAMPLE_RATE)
  assert.equal(capped.size, 44 + MAX_SECONDS * SAMPLE_RATE * 2)
  assert.ok(capped.size <= MAX_BYTES)

  // Same-rate input where actual chunk samples < declared totalLength must not pad trailing zeros
  const shortChunk = new Float32Array([0.1, 0.2, 0.3])
  const trimmed = resampleLinear([shortChunk], 10, SAMPLE_RATE, SAMPLE_RATE)
  assert.equal(trimmed.length, 3)
})

test('startRecording cancelled during getUserMedia stops stream tracks without recreating or resuming AudioContext', async () => {
  const track = new FakeTrack()
  const stream = new FakeStream(track)
  let resolveStream!: (value: MediaStream) => void
  const streamPromise = new Promise<MediaStream>((resolve) => {
    resolveStream = resolve
  })

  setGlobal('navigator', {
    mediaDevices: {
      getUserMedia: () => streamPromise,
    },
  })

  const createdContexts: FakeAudioContext[] = []
  setGlobal(
    'AudioContext',
    class {
      constructor() {
        const ctx = new FakeAudioContext(SAMPLE_RATE, 'suspended', false)
        createdContexts.push(ctx)
        return ctx
      }
    }
  )

  const prepared = prepareAudioContext()
  assert.ok(prepared !== null)
  assert.equal(createdContexts.length, 1)
  assert.equal(createdContexts[0].resumeCalls, 1)

  let cancelled = false
  const recordingPromise = startRecording({
    context: prepared,
    isCancelled: () => cancelled,
    onLimit: () => {},
  })

  // Simulate user cancelling while permission dialog / getUserMedia is pending
  cancelled = true
  await prepared.close()
  assert.equal(createdContexts[0].state, 'closed')

  // Late getUserMedia resolution must stop tracks immediately without creating/resuming a new AudioContext
  resolveStream(stream as unknown as MediaStream)
  await assert.rejects(recordingPromise, (error: unknown) => {
    assert.ok(error instanceof DOMException)
    assert.equal(error.name, 'AbortError')
    return true
  })

  assert.equal(track.stopped, true)
  assert.equal(createdContexts.length, 1)
  assert.equal(createdContexts[0].resumeCalls, 1)
})

test('startRecording retries OverconstrainedError, falls back on NotSupportedError, resumes AudioContext, and handles track.onended', async () => {
  const track = new FakeTrack()
  const stream = new FakeStream(track)
  const calls: MediaStreamConstraints[] = []

  setGlobal('navigator', {
    mediaDevices: {
      getUserMedia: async (constraints: MediaStreamConstraints) => {
        calls.push(constraints)
        if (calls.length === 1) {
          throw new DOMException('channelCount unsupported', 'OverconstrainedError')
        }
        return stream as unknown as MediaStream
      },
    },
  })

  const createdContexts: FakeAudioContext[] = []
  setGlobal(
    'AudioContext',
    class {
      constructor(options?: AudioContextOptions) {
        if (options?.sampleRate === SAMPLE_RATE) {
          const ctx = new FakeAudioContext(SAMPLE_RATE, 'suspended', true)
          createdContexts.push(ctx)
          return ctx
        }
        const ctx = new FakeAudioContext(48000, 'suspended', false)
        createdContexts.push(ctx)
        return ctx
      }
    }
  )

  const prepared = prepareAudioContext()
  assert.ok(prepared !== null)
  assert.equal(createdContexts.length, 1)
  assert.equal(createdContexts[0].resumeCalls, 1)

  let interrupted = 0
  let limited = 0
  const recording = await startRecording({
    context: prepared,
    onLimit: () => {
      limited++
    },
    onInterrupted: () => {
      interrupted++
    },
  })

  // Retried getUserMedia with { audio: true }
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1], { audio: true })

  // First 16kHz context threw NotSupportedError on createMediaStreamSource -> closed & fell back to 48kHz
  assert.equal(createdContexts.length, 2)
  assert.equal(createdContexts[0].closeCalls, 1)
  const activeContext = createdContexts[1]
  assert.equal(activeContext.state, 'running')
  assert.equal(activeContext.resumeCalls, 1)

  // Feed 3000 samples at 48kHz (uses actual chunk length, not hardcoded 4096) -> 1000 samples at 16kHz
  activeContext.processor.emit(new Float32Array(3000).fill(0.25))
  assert.equal(limited, 0)

  // Unexpected hardware disconnect triggers onInterrupted once
  track.emitEnded()
  assert.equal(interrupted, 1)

  const blob = await recording.stop()
  assert.ok(blob !== null)
  assert.equal(track.stopped, true)
  assert.equal(activeContext.closeCalls, 1)

  const header = await readWavHeader(blob)
  assert.equal(header.sampleRate, SAMPLE_RATE)
  assert.equal(header.dataSize, 1000 * 2)

  // Stopping removes ended listener so subsequent events do not fire onInterrupted
  track.emitEnded()
  assert.equal(interrupted, 1)
})

test('startRecording computes 120s limit from actual sampleRate instead of hardcoded 16kHz', async () => {
  const track = new FakeTrack()
  const stream = new FakeStream(track)
  setGlobal('navigator', {
    mediaDevices: {
      getUserMedia: async () => stream as unknown as MediaStream,
    },
  })

  const ctx48k = new FakeAudioContext(48000, 'running', false)
  setGlobal(
    'AudioContext',
    class {
      constructor() {
        return ctx48k
      }
    }
  )

  let limited = 0
  const recording = await startRecording({
    onLimit: () => {
      limited++
    },
  })

  // 40 seconds at 48kHz = 1,920,000 samples (would have falsely triggered 120s limit at 16kHz!)
  ctx48k.processor.emit(new Float32Array(1_920_000))
  assert.equal(limited, 0)

  // Additional 80 seconds at 48kHz reaches 120s total -> triggers onLimit exactly once
  ctx48k.processor.emit(new Float32Array(3_840_000))
  assert.equal(limited, 1)

  recording.cancel()
  assert.equal(track.stopped, true)
})

test('getVoiceUnavailableReason separates non-HTTPS from unsupported browser capabilities', () => {
  setGlobal('window', { isSecureContext: false })
  setGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({}) } })
  setGlobal('AudioContext', FakeAudioContext)
  assert.equal(getVoiceUnavailableReason(), 'insecure')

  setGlobal('window', { isSecureContext: true })
  setGlobal('navigator', {})
  assert.equal(isRecordingSupported(), false)
  assert.equal(getVoiceUnavailableReason(), 'unsupported')

  setGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({}) } })
  setGlobal('AudioContext', undefined)
  setGlobal('webkitAudioContext', undefined)
  assert.equal(isRecordingSupported(), false)
  assert.equal(getVoiceUnavailableReason(), 'unsupported')

  setGlobal('AudioContext', FakeAudioContext)
  assert.equal(isRecordingSupported(), true)
  assert.equal(getVoiceUnavailableReason(), null)
})

test('describeRecordingError and describeTranscribeError map all failure classes and i18n keys exist in zh and en', () => {
  assert.deepEqual(describeRecordingError(new DOMException('denied', 'NotAllowedError')), {
    key: 'voiceInputPermissionDenied',
  })
  assert.deepEqual(describeRecordingError(new DOMException('security', 'SecurityError')), {
    key: 'voiceInputPermissionDenied',
  })
  assert.deepEqual(describeRecordingError(new DOMException('missing', 'NotFoundError')), {
    key: 'voiceInputNoDevice',
  })
  assert.deepEqual(describeRecordingError(new DOMException('constraints', 'OverconstrainedError')), {
    key: 'voiceInputNoDevice',
  })
  assert.deepEqual(describeRecordingError(new DOMException('busy', 'NotReadableError')), {
    key: 'voiceInputDeviceBusy',
  })
  assert.deepEqual(describeRecordingError(new DOMException('aborted', 'AbortError')), {
    key: 'voiceInputDeviceBusy',
  })
  assert.deepEqual(describeRecordingError(new TypeError('missing mediaDevices')), {
    key: 'voiceInputUnsupported',
  })
  assert.deepEqual(describeRecordingError(new Error('unexpected')), {
    key: 'voiceInputFailed',
  })

  assert.deepEqual(describeTranscribeError(new ApiError('http', 'unauthorized', 401)), {
    key: 'apiKeyInvalidRetry',
  })
  assert.deepEqual(describeTranscribeError(new ApiError('http', 'balance', 402)), {
    key: 'insufficientBalance',
  })
  assert.deepEqual(describeTranscribeError(new ApiError('http', 'not found', 404)), {
    key: 'voiceInputUnavailable',
  })
  assert.deepEqual(describeTranscribeError(new ApiError('http', 'unavailable', 503)), {
    key: 'voiceInputUnavailable',
  })
  assert.deepEqual(describeTranscribeError(new ApiError('http', 'too large', 413)), {
    key: 'voiceInputTooLong',
  })
  assert.deepEqual(describeTranscribeError(new ApiError('http', 'rate limit', 429)), {
    key: 'rateLimited',
  })
  assert.deepEqual(describeTranscribeError(new ApiError('network', 'offline')), {
    key: 'commonNetworkErrorToast',
  })
  assert.deepEqual(describeTranscribeError(new ApiError('http', 'server error', 500)), {
    key: 'voiceInputFailed',
  })

  for (const key of [
    'voiceInputUnavailable',
    'voiceInputDeviceBusy',
    'voiceInputUnsupported',
    'voiceInputTooLong',
    'voiceInputRequiresHttps',
  ] as const) {
    assert.ok(zh[key].length > 0, `zh.${key} should be non-empty`)
    assert.ok(en[key].length > 0, `en.${key} should be non-empty`)
  }
})

test('describeReadAloudError maps HTTP, protocol, and network errors accurately', () => {
  assert.deepEqual(describeReadAloudError(new ApiError('protocol', 'bad payload', 200)), 'bad payload')
  assert.deepEqual(describeReadAloudError(new ApiError('http', 'unreadable', 400)), {
    key: 'ttsUnavailable',
  })
  assert.deepEqual(describeReadAloudError(new ApiError('http', 'too long', 422)), {
    key: 'ttsUnavailable',
  })
  assert.deepEqual(describeReadAloudError(new ApiError('http', 'unauthorized', 401)), {
    key: 'apiKeyInvalidRetry',
  })
  assert.deepEqual(describeReadAloudError(new ApiError('http', 'balance', 402)), {
    key: 'insufficientBalance',
  })
  assert.deepEqual(describeReadAloudError(new ApiError('http', 'rate limit', 429)), {
    key: 'rateLimited',
  })
  assert.deepEqual(describeReadAloudError(new ApiError('network', 'offline')), {
    key: 'commonNetworkErrorToast',
  })
  assert.deepEqual(describeReadAloudError(new ApiError('http', 'not found', 404)), {
    key: 'ttsFailed',
  })
})

test('synthesize rejects non-audio JSON/HTML 200 responses and toggleReadAloud handles AudioContext fallback and early source end', async () => {
  setGlobal('fetch', async () =>
    new Response(JSON.stringify({ error: { message: 'unexpected json' } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  )
  await assert.rejects(
    synthesize('sk-test', 'hello', 'stella', new AbortController().signal),
    (error: unknown) => {
      assert.ok(error instanceof ApiError)
      assert.equal(error.kind, 'protocol')
      assert.equal(error.message, 'unexpected json')
      return true
    }
  )

  // PCM stream where the scheduled AudioBufferSourceNode finishes before reader.read() yields done=true
  let closeStream!: () => void
  const pcmStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([0x00, 0x10, 0x00, 0x20]))
      closeStream = () => controller.close()
    },
  })
  setGlobal('fetch', async () => new Response(pcmStream, { status: 200, headers: { 'Content-Type': 'audio/pcm' } }))

  const createdContexts: Array<{
    sampleRate: number
    resumed: boolean
    closed: boolean
    lastSource?: { onended: (() => void) | null }
  }> = []
  setGlobal('AudioContext', undefined)
  setGlobal(
    'webkitAudioContext',
    class {
      state: AudioContextState = 'suspended'
      currentTime = 0
      sampleRate: number
      destination = {}
      resumed = false
      closed = false
      lastSource?: { onended: (() => void) | null }

      constructor(options?: AudioContextOptions) {
        if (options?.sampleRate === 24000) {
          throw new DOMException('unsupported rate', 'NotSupportedError')
        }
        this.sampleRate = 48000
        createdContexts.push(this)
      }

      async resume() {
        this.resumed = true
        this.state = 'running'
      }

      async close() {
        this.closed = true
        this.state = 'closed'
      }

      createBuffer(channels: number, length: number, sampleRate: number) {
        assert.equal(channels, 1)
        assert.equal(sampleRate, 24000)
        return {
          duration: length / sampleRate,
          copyToChannel: () => {},
        }
      }

      createBufferSource() {
        const source = {
          buffer: null,
          onended: null as (() => void) | null,
          connect: () => {},
          start: () => {
            // Simulate source finishing before EOF arrives
            queueMicrotask(() => source.onended?.())
          },
        }
        this.lastSource = source
        return source
      }
    }
  )

  const errors: unknown[] = []
  toggleReadAloud('msg-1', '测试你好', (err) => errors.push(err))
  assert.equal(createdContexts.length, 1)
  assert.equal(createdContexts[0].resumed, true)

  // Allow fetch + first chunk + onended microtask to settle while stream is still open
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(useReadAloud.getState().status, 'playing')

  // Now close the stream; finish() must run immediately because source already ended
  closeStream()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(errors, [])
  assert.equal(useReadAloud.getState().status, 'idle')
  assert.equal(useReadAloud.getState().messageId, null)
  assert.equal(createdContexts[0].closed, true)
  stopReadAloud()
})
