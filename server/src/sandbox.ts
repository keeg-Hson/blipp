import { execFile } from 'node:child_process';
import { readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { manifestSchema, maxBytes, maxDuration } from './api.js';

const run = promisify(execFile);
const limits = { timeout: 25_000, maxBuffer: 256 * 1024, killSignal: 'SIGKILL' as const };
const inputFlags = ['-protocol_whitelist', 'file', '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2'];
const probeSchema = z.object({
  format: z.object({
    duration: z.coerce.number().positive().max(16),
    start_time: z.coerce.number().finite(),
  }),
  streams: z.array(z.object({
    codec_type: z.enum(['video', 'audio']),
    codec_name: z.string(),
    width: z.number().optional(),
    height: z.number().optional(),
    duration: z.coerce.number().positive().max(16),
    start_time: z.coerce.number().finite(),
    disposition: z.object({ attached_pic: z.number() }),
  })).min(1).max(2),
});

async function probe(path: string, signal: AbortSignal) {
  const info = await stat(path);
  if (info.size <= 0 || info.size > maxBytes) throw new Error('Media size out of bounds');
  const { stdout } = await run('ffprobe', [
    '-v', 'error', '-max_alloc', '67108864', ...inputFlags, '-show_streams', '-show_format', '-of', 'json', path,
  ], { ...limits, signal });
  const { streams, format } = probeSchema.parse(JSON.parse(stdout));
  const video = streams.filter(s => s.codec_type === 'video');
  const audio = streams.filter(s => s.codec_type === 'audio');
  const track = video[0];
  if (!track || video.length !== 1 || audio.length > 1 || track.disposition.attached_pic ||
      !['h264', 'hevc'].includes(track.codec_name) || (audio[0] && audio[0].codec_name !== 'aac') ||
      !track.width || !track.height || track.width > 1920 || track.height > 1920 ||
      track.width * track.height > 1920 * 1080 || Math.abs(track.start_time) > 1 ||
      Math.abs(audio[0]?.start_time ?? 0) > 1) {
    throw new Error('Unsupported media tracks or dimensions');
  }
  return { track, audio: audio[0], duration: format.duration, start: format.start_time };
}

async function ffmpeg(signal: AbortSignal, args: string[]) {
  await run('ffmpeg', [
    '-nostdin', '-v', 'error', '-xerror', '-max_alloc', '67108864',
    '-filter_threads', '1', '-filter_complex_threads', '1', ...args,
  ], { ...limits, signal });
}

export async function render(directory: string, input: unknown) {
  const { edits, crop } = manifestSchema.parse(input);
  const signal = AbortSignal.timeout(90_000);
  let runningMs = 0;
  let rawSeconds = 0;
  const list: string[] = [];
  for (const [index, edit] of edits.entries()) {
    const source = join(directory, `source-${index}.mp4`);
    const { track, audio, duration, start } = await probe(source, signal);
    rawSeconds += track.duration;
    if (edit.endMs / 1000 > track.duration + 0.000001 ||
        track.duration + Math.max(0, track.start_time - start) > duration + 0.1 ||
        rawSeconds > maxDuration / 1000 + 0.1) {
      throw new Error('Edit or source duration exceeds media bounds');
    }
    const seconds = (edit.endMs - edit.startMs) / 1000;
    runningMs += edit.endMs - edit.startMs;
    const part = `part-${index}.mov`;
    const width = Math.ceil(720 * crop.zoom / 2) * 2;
    const height = Math.ceil(1280 * crop.zoom / 2) * 2;
    const videoFilter = [
      `scale=${width}:${height}:force_original_aspect_ratio=increase:force_divisible_by=2`,
      `crop=720:1280:(in_w-out_w)*${crop.x}:(in_h-out_h)*${crop.y}`,
      'setsar=1', 'fps=30', 'format=yuv420p',
    ].join(',');
    const seek = edit.startMs / 1000 + track.start_time - start;
    await ffmpeg(signal, [
      ...inputFlags, '-max_pixels', '2100000', '-threads', '1', '-i', source,
      ...(!audio ? ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo'] : []),
      '-ss', String(Math.max(0, seek)), '-t', String(seconds),
      '-map', '0:v:0', '-map', audio ? '0:a:0' : '1:a:0',
      '-vf', videoFilter, '-af', 'aresample=48000:async=1:first_pts=0,apad',
      '-ac', '2', '-c:a', 'pcm_s16le',
      '-c:v', 'libx264', '-threads', '1', '-preset', 'veryfast', '-crf', '23',
      '-map_metadata', '-1', '-map_chapters', '-1', '-y', join(directory, part),
    ]);
    list.push(`file '${part}'`);
  }
  const concatenation = join(directory, 'parts.txt');
  await writeFile(concatenation, list.join('\n') + '\n');
  const output = join(directory, 'playback.mp4');
  await ffmpeg(signal, [
    '-protocol_whitelist', 'file', '-f', 'concat', '-safe', '1', '-i', concatenation,
    '-t', String(runningMs / 1000), '-map_metadata', '-1', '-map_chapters', '-1',
    '-c:v', 'copy', '-c:a', 'aac', '-movflags', '+faststart', '-y', output,
  ]);
  const rendered = await probe(output, signal);
  if (rendered.track.codec_name !== 'h264' || rendered.track.width !== 720 || rendered.track.height !== 1280 ||
      !rendered.audio || Math.abs(rendered.track.duration - runningMs / 1000) > 0.08 ||
      rendered.duration > maxDuration / 1000 + 0.08) throw new Error('Invalid rendition');
  await ffmpeg(signal, [
    ...inputFlags, '-threads', '1', '-i', output,
    '-map', '0:v:0', '-frames:v', '1', '-vf', 'scale=360:640',
    '-c:v', 'mjpeg', '-threads', '1', '-update', '1', '-y', join(directory, 'thumbnail.jpg'),
  ]);
}

async function processQueue(root: string) {
  for (;;) {
    for (const name of await readdir(root)) {
      if (!z.uuid().safeParse(name).success) continue;
      const directory = join(root, name);
      try {
        await rename(join(directory, 'ready.json'), join(directory, 'processing.json'));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      let success = false;
      try {
        const manifest = await readFile(join(directory, 'processing.json'), 'utf8');
        await render(directory, JSON.parse(manifest));
        success = true;
      } catch {
        // Parser diagnostics are intentionally excluded from the API response.
      }
      try {
        await writeFile(join(directory, 'result.tmp'), success ? 'ok' : 'invalid');
        await rename(join(directory, 'result.tmp'), join(directory, 'result'));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    await sleep(200);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await processQueue(process.env.BLIPP_SPOOL ?? '/spool');
}
