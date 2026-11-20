// Where one voice's samples go: a sink takes 48 kHz mono 16-bit PCM in timeline order and writes a file.
//   wavSink(path)    uncompressed, written synchronously (exact; what the golden harness checks sample for sample)
//   opusSink(path)   Ogg Opus through ffmpeg, encoded while recording: about 1/19 the size of WAV at 40 kbps.
//                    ffmpeg writes whole Ogg pages as it goes, so a crash leaves a playable file up to the last page.
// A sink:  { file, codec, write(Int16Array), close() -> Promise<{ ok, note? }> }
// If the encoder dies mid-recording, the Opus sink carries on into a WAV beside it (file.partN.wav) and says where
// that part starts on the timeline, so nothing said after the failure is lost.
import { closeSync, openSync, writeSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { basename } from 'node:path';
import { SAMPLE_RATE, wavHeader } from './audio.mjs';

export function wavSink(path) {
  const fd = openSync(path, 'w');
  writeSync(fd, wavHeader(0)); // sizes patched on close; core/recover.mjs fixes them after a crash
  let samples = 0;
  return {
    file: basename(path), codec: 'wav',
    write(pcm) {
      writeSync(fd, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
      samples += pcm.length;
    },
    async close() {
      writeSync(fd, wavHeader(samples), 0, 44, 0);
      closeSync(fd);
      return { ok: true };
    },
  };
}

let ffmpegPath; // undefined: not looked for yet; null: not found
export function findFfmpeg() {
  if (ffmpegPath !== undefined) return ffmpegPath;
  for (const candidate of [process.env.XRTM_FFMPEG, 'ffmpeg'].filter(Boolean)) {
    try {
      const r = spawnSync(candidate, ['-hide_banner', '-encoders'], { encoding: 'utf8', windowsHide: true });
      if (r.status === 0 && /libopus/.test(r.stdout)) return (ffmpegPath = candidate);
    } catch { /* not this one */ }
  }
  return (ffmpegPath = null);
}

// The best codec this machine can record with: Opus when ffmpeg (with libopus) is installed, else WAV.
export const bestVoiceCodec = () => (findFfmpeg() ? 'opus' : 'wav');

export function opusSink(path, { kbps = 40, onProblem = () => {} } = {}) {
  const ffmpeg = findFfmpeg();
  if (!ffmpeg) throw new Error('ffmpeg with libopus was not found (install ffmpeg, or set XRTM_FFMPEG to its path)');
  // "lowdelay" makes libopus use its CELT coder only. Its speech coder (SILK, used by "voip", and by "audio" at low
  // bitrates) produced loud bursts on the test rig's synthetic voices at every bitrate tried; CELT reproduced them
  // within 1% (2026-11-19, Altspace/test/capture.test.mjs checks this). CELT is a little less efficient on speech,
  // so the default is 40 kbps rather than 32. 20 ms frames; pages at most 0.5 s long, flushed as written.
  const child = spawn(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-f', 's16le', '-ar', String(SAMPLE_RATE), '-ac', '1', '-i', 'pipe:0',
    '-c:a', 'libopus', '-b:a', `${kbps}k`, '-vbr', 'on', '-application', 'lowdelay', '-frame_duration', '20',
    '-page_duration', '500000', '-flush_packets', '1', '-f', 'ogg', '-y', path,
  ], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
  let samples = 0;
  let failed = null;      // why the encoder stopped taking audio
  let fallback = null;    // the WAV that takes over
  const parts = [];       // [{ file, startSample }] for audio written after a failure
  let stderr = '';
  child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
  const exited = new Promise((resolve) => child.once('close', (code) => resolve(code)));
  const fail = (why) => {
    if (failed) return;
    failed = String(why);
    onProblem(`opus encoder for ${basename(path)} stopped (${failed}); continuing in WAV`);
  };
  child.once('error', (e) => fail(e.message));
  child.stdin.on('error', (e) => fail(e.message)); // EPIPE when ffmpeg has died
  exited.then((code) => { if (code !== 0 && !closing) fail(`exit ${code}: ${stderr.trim().split('\n').at(-1) || 'no message'}`); });
  let closing = false;

  return {
    file: basename(path), codec: 'opus', kbps, parts,
    write(pcm) {
      if (!failed) {
        // Copied: the caller's buffer may be reused before the pipe has taken it.
        child.stdin.write(Buffer.from(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)));
      } else {
        if (!fallback) {
          const file = path.replace(/\.opus$/, `.part${parts.length + 2}.wav`);
          fallback = wavSink(file);
          parts.push({ file: basename(file), startSample: samples });
        }
        fallback.write(pcm);
      }
      samples += pcm.length;
    },
    async close() {
      closing = true;
      if (!failed) child.stdin.end();
      const code = await exited;
      if (fallback) await fallback.close();
      return { ok: code === 0 && !failed, ...(failed ? { note: failed } : {}), ...(parts.length ? { parts } : {}) };
    },
  };
}

export function voiceSink(path, codec, options) {
  if (codec === 'opus') return opusSink(path, options);
  if (codec === 'wav') return wavSink(path);
  throw new RangeError(`unknown voice codec "${codec}" (use "opus" or "wav")`);
}

export const voiceExtension = (codec) => (codec === 'opus' ? 'opus' : 'wav');

// Decodes any voice file to 48 kHz mono Int16 (for mixes, tests and the viewer's waveform). WAVs are read directly.
export function decodeVoiceFile(path) {
  if (/\.wav$/i.test(path)) return null; // callers read WAV themselves (44-byte header)
  const ffmpeg = findFfmpeg();
  if (!ffmpeg) throw new Error(`${basename(path)} needs ffmpeg to decode`);
  const r = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', path, '-f', 's16le', '-ar', String(SAMPLE_RATE), '-ac', '1', 'pipe:1'], { maxBuffer: 2 ** 31 - 1, windowsHide: true });
  if (r.status !== 0) throw new Error(`ffmpeg could not decode ${basename(path)}: ${String(r.stderr).trim().split('\n').at(-1)}`);
  return new Int16Array(r.stdout.buffer, r.stdout.byteOffset, Math.floor(r.stdout.byteLength / 2));
}
