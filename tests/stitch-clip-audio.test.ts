import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { resolveMediaBinaries, stitchClips, videoEncoderArgs, type StitchOptions } from '../server/media/ffmpeg.ts';

const exec = promisify(execFile);
const { ffmpeg, ffprobe } = await resolveMediaBinaries();

test('clip sound that ends before its picture neither shifts later sound nor shortens the export',
  { skip: !ffmpeg || !ffprobe }, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-clip-audio-'));
    t.after(() => rm(root, { force: true, recursive: true }));
    const width = 160, height = 120, fps = 24, rate = 8000;
    const source = async (name: string, videoSec: number, audioSec: number) => {
      const file = path.join(root, name + '.mp4');
      await exec(ffmpeg!, [
        '-v', 'error', '-f', 'lavfi', '-i', `testsrc2=s=${width}x${height}:r=${fps}:d=${videoSec}`,
        '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=44100:duration=${audioSec}`,
        ...await videoEncoderArgs(ffmpeg!, width, height, fps), '-pix_fmt', 'yuv420p', '-c:a', 'aac', file,
      ]);
      return file;
    };
    const short = await source('short', 3, 1);
    const full = await source('full', 3, 3);
    const music = path.join(root, 'music.wav');
    await exec(ffmpeg!, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=200:sample_rate=44100:duration=2', music]);
    const audioTracks = [{ path: music, role: 'bgm' as const, loop: true, volume: 1 }];

    const render = async (name: string, options: Pick<StitchOptions, 'clips' | 'audioTracks'>) => {
      const outputPath = path.join(root, name + '-export.mp4');
      await stitchClips({ ...options, outputPath, width, height, fps });
      const { stdout: frames } = await exec(ffprobe!, [
        '-v', 'error', '-select_streams', 'v:0', '-count_frames',
        '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', outputPath,
      ]);
      const { stdout: pcm } = await exec(ffmpeg!, [
        '-v', 'error', '-i', outputPath, '-map', '0:a', '-ac', '1', '-ar', String(rate), '-f', 's16le', '-',
      ], { encoding: 'buffer' });
      const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2);
      const peak = (from: number, to: number) =>
        samples.subarray(from * rate, to * rate).reduce((max, sample) => Math.max(max, Math.abs(sample)), 0);
      return { frames: Number(frames), peak };
    };

    await t.test('added music keeps every frame and plays to the end', async () => {
      const clips = [{ path: short }];
      const plain = await render('short', { clips });
      const { frames, peak } = await render('short-music', { clips, audioTracks });
      assert.equal(frames, plain.frames);
      assert.ok(peak(2.8, 2.95) > 1000);
    });

    await t.test('added music keeps the last frames of a trimmed clip', async () => {
      const clips = [{ path: full, trimStartSec: 0, trimEndSec: 2.4, durationSec: 2.4 }];
      const plain = await render('trimmed', { clips });
      const mixed = await render('trimmed-music', { clips, audioTracks });
      assert.equal(mixed.frames, plain.frames);
    });

    await t.test('the next clip is heard with its own picture after a transition', async () => {
      const { peak } = await render('transition', {
        clips: [{ path: short }, { path: full, transitionIn: 'fade', transitionDurationSec: 0.5 }],
      });
      assert.ok(peak(0.2, 0.8) > 1000);
      assert.ok(peak(1.2, 2.4) < 50, 'silent until the second clip fades in at 2.5s');
      assert.ok(peak(3.2, 5.2) > 1000);
    });

    await t.test('a trim past the end of the sound still mixes', async () => {
      const clips = [{ path: short, trimStartSec: 1.5, trimEndSec: 3, durationSec: 1.5 }];
      const plain = await render('trim-past-sound', { clips });
      const { frames, peak } = await render('trim-past-sound-music', { clips, audioTracks });
      assert.equal(frames, plain.frames);
      assert.ok(peak(1.2, 1.45) > 1000);
    });
  });
