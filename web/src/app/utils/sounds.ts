import { BLOCK_EVENT } from '@bitcoin-ui/scene/contract'

const [ATTACH] = BLOCK_EVENT.attach
/** Hz: rising radio tones, the last held as the block joins the chain. */
const TONES = [293.66, 440, 587.33, 739.99]
const CHORD = [73.42, 110, 146.83, 220, 329.63, 369.99]

/** Two channels of noise; `decay` above 0 makes it die away, as a hall's echo does. */
function noise(audio: BaseAudioContext, seconds: number, decay: number) {
  const { sampleRate } = audio
  const length = sampleRate * seconds
  const buffer = new AudioBuffer({ length, numberOfChannels: 2, sampleRate })
  for (const channel of [0, 1]) {
    const data = buffer.getChannelData(channel)
    for (let i = 0; i < length; i++)
      data[i] = (Math.random() * 2 - 1) * (1 - i / length) ** decay
  }
  return buffer
}

/** The hall a sound plays in, `size` seconds deep, and the instruments in it. Times are seconds from now. */
function space(
  audio: BaseAudioContext,
  to: AudioNode,
  size: number,
  echo: number,
) {
  const now = audio.currentTime

  const out = new DynamicsCompressorNode(audio, {
    threshold: -16,
    ratio: 4,
    attack: 0.02,
    release: 0.4,
  })
  out.connect(new GainNode(audio, { gain: 3.75 })).connect(to)
  const dry = new GainNode(audio, { gain: 0.5 })
  dry.connect(out)
  const hall = new DelayNode(audio, { delayTime: 0.06 })
  hall
    .connect(new ConvolverNode(audio, { buffer: noise(audio, size, 3) }))
    .connect(new BiquadFilterNode(audio, { frequency: 3200, Q: 0.3 }))
    .connect(new GainNode(audio, { gain: 0.9 }))
    .connect(out)

  // Each echo is darker than the last and comes from the other side.
  const sides = [-0.85, 0.85].map(pan => {
    const delay = new DelayNode(audio, { delayTime: 0.42 })
    const side = new StereoPannerNode(audio, { pan })
    delay.connect(side)
    side.connect(dry)
    side.connect(hall)
    return delay
  })
  sides.forEach((delay, i) =>
    delay
      .connect(new BiquadFilterNode(audio, { frequency: 2600, Q: 0.3 }))
      .connect(new GainNode(audio, { gain: 0.55 }))
      .connect(sides[1 - i]),
  )

  /** Silence that swells to `peak` at `top` and is gone by `end`. */
  const swell = (peak: number, start: number, top: number, end: number) => {
    const node = new GainNode(audio, { gain: 0 })
    node.gain.setValueAtTime(0.0001, now + start)
    node.gain.exponentialRampToValueAtTime(peak, now + top)
    node.gain.exponentialRampToValueAtTime(0.0001, now + end)
    node.connect(dry)
    node.connect(hall)
    return node
  }

  const voice = (
    options: OscillatorOptions,
    start: number,
    end: number,
    to: AudioNode | AudioParam,
    gain = 1,
  ) => {
    const node = new OscillatorNode(audio, options)
    const level = new GainNode(audio, { gain })
    node.connect(level)
    if (to instanceof AudioParam) level.connect(to)
    else level.connect(to)
    node.start(now + start)
    node.stop(now + end)
    return node
  }

  const hiss = noise(audio, 3, 0)
  /** Noise around a pitch that moves through `[time, Hz]` points. */
  const wind = (points: [number, number][], Q: number, to: GainNode) => {
    const [[start, from], ...rest] = points
    const [end] = points[points.length - 1]
    const band = new BiquadFilterNode(audio, { type: 'bandpass', Q })
    band.frequency.setValueAtTime(from, now + start)
    for (const [time, hz] of rest)
      band.frequency.exponentialRampToValueAtTime(hz, now + time)
    const source = new AudioBufferSourceNode(audio, { buffer: hiss })
    source.connect(band).connect(to)
    source.start(now + start)
    source.stop(now + end)
  }

  const tone = (frequency: number, start: number, end: number) => {
    const volume = swell(0.17, start, start + 0.012, end)
    volume.connect(new GainNode(audio, { gain: echo })).connect(sides[0])
    // A fast flutter in the loudness is what makes it sound like radio.
    const flutter = new GainNode(audio, { gain: 0.78 })
    flutter.connect(volume)
    voice({ frequency: 31 }, start, end, flutter.gain, 0.22)
    voice({ type: 'triangle', frequency }, start, end, flutter)
    voice({ frequency: frequency * 2 }, start, end, flutter, 0.25)
    wind(
      [
        [start, 2600],
        [start + 0.3, 1800],
      ],
      3,
      swell(0.025, start, start + 0.03, start + 0.3),
    )
  }

  return { now, swell, voice, wind, tone }
}

/** Radio tones rising out of deep space, answered by a warm chord as the block joins the chain. Returns its length in seconds, echoes included. */
export function minedSound(audio: BaseAudioContext, to: AudioNode) {
  const { now, swell, voice, wind, tone } = space(audio, to, 5, 1)

  wind(
    [
      [0, 400],
      [ATTACH, 1600],
      [2.8, 300],
    ],
    1.2,
    swell(0.12, 0, ATTACH - 0.2, 2.8),
  )

  TONES.forEach((frequency, i) => {
    const start = ATTACH + 0.04 - (TONES.length - 1 - i) * 0.38
    tone(frequency, start, start + (i === TONES.length - 1 ? 2.4 : 0.9))
  })

  const end = ATTACH + 5.2
  const pad = new BiquadFilterNode(audio, { Q: 1.2 })
  pad.frequency.setValueAtTime(180, now + ATTACH)
  pad.frequency.exponentialRampToValueAtTime(1700, now + ATTACH + 1.1)
  pad.frequency.exponentialRampToValueAtTime(160, now + end)
  pad.connect(swell(0.075, ATTACH, ATTACH + 1.1, end))
  for (const frequency of CHORD)
    for (const detune of [-6, 6]) {
      const saw = voice(
        { type: 'sawtooth', frequency, detune },
        ATTACH,
        end,
        pad,
      )
      voice({ frequency: 0.3 }, ATTACH, end, saw.detune, 4)
    }

  return 9
}

/** One of the same radio tones, short: sound is on. Returns its length in seconds, echoes included. */
export function readySound(audio: BaseAudioContext, to: AudioNode) {
  space(audio, to, 1, 0.04).tone(TONES[2], 0.02, 0.16)
  return 2
}
