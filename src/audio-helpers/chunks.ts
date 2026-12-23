// Maintained by hand and listed in .fernignore, so SDK regeneration leaves it in place.

import type { Uploadable } from "../core/file/index.js";
import { checkChoice, checkInteger } from "./checks.js";
import { checkDownmixStrategy, checkSentAsIs, type DownmixStrategy, downmixWav } from "./downmix.js";
import { UnsupportedAudioError } from "./errors.js";
import { checkFile, type PcmFormat, preparePcm, readFile } from "./files.js";
import { type FlacAudio, flacChannels, flacOffset, HEADER_BYTES, parseFlac } from "./flac.js";
import { ceilDiv, floorDiv, roundDiv } from "./integers.js";
import { framesNeededBefore, isMp3, type Mp3Audio, mp3Chunk, parseMp3 } from "./mp3.js";
import { isWav, parseWav, type WavAudio, wavChunk } from "./wav.js";

// The Decisions API accepts audio up to 5 minutes long.
const MAX_CHUNK_MS = 300_000;

// The API accepts a request body of up to this many bytes, its JSON part and multipart headers included.
const MAX_REQUEST_BYTES = 25_000_000;

// The rest is left for the JSON part and multipart headers, so a chunk this size is accepted with any
// common request.
const MAX_CHUNK_BYTES = 24_000_000;

const SPLITS = ["even", "fixed"] as const;

export type ChunkSplit = (typeof SPLITS)[number];

/** One chunk of a longer recording, a complete audio file to send to the Decisions API on its own. */
export interface AudioChunk {
    /** Position of the chunk in the recording, starting at 0. */
    readonly index: number;
    /**
     * Where the chunk starts in the recording, in milliseconds, rounded to the nearest millisecond.
     * The first chunk of an MP3 file can start a few tens of milliseconds before 0.
     */
    readonly startMs: number;
    /** Where the chunk ends in the recording, in milliseconds, rounded to the nearest millisecond. */
    readonly endMs: number;
    /** A complete MP3, WAV, or FLAC file. Raw PCM input yields WAV with the output rate and channel count. */
    readonly data: Uint8Array;
}

export declare namespace iterAudioChunks {
    export interface Options {
        /** Raw signed 16-bit little-endian PCM at 16000, 44100 or 48000 Hz. With "none", PCM must be mono. */
        pcm?: PcmFormat;
        /**
         * The longest a chunk can be, in milliseconds, from 1 to 300000. A WAV or FLAC chunk must also be at
         * most 24,000,000 bytes, which leaves room for the rest of its request within the API's limit
         * of 25,000,000 bytes. 5 minutes of WAV fits only at just under 80,000 bytes per second, and
         * always fits for mono or stereo under "mix". With "even", a WAV or FLAC file that does not fit is cut
         * into shorter chunks that do. With "fixed", it throws, and 16-bit stereo that is not mixed
         * down needs a `maxChunkMs` of at most 136054 at 44.1 kHz and 124999 at 48 kHz.
         */
        maxChunkMs: number;
        /** Where in the recording to start, in milliseconds. Defaults to the start of the recording. */
        startMs?: number;
        /**
         * Where in the recording to stop, in milliseconds, no later than the recording's duration.
         * Defaults to the end of the recording.
         */
        endMs?: number;
        /**
         * "even" (default) balances chunk lengths. "fixed" fills each chunk up to `maxChunkMs`
         * where the format allows.
         */
        split?: ChunkSplit;
        /**
         * How WAV or raw PCM is mixed down before it is cut. Audio above 16 kHz is resampled to 16 kHz
         * with the filter the API uses, and audio at 16 kHz or below keeps its rate. Resampled audio
         * is written as 32-bit floating point, the format the API converts every file to, so loud
         * audio cannot clip.
         *
         * 1. "mix", the default, mixes two channels into one the way the API does, adding them at
         *    -3 dB each, so the model hears the same audio as it would from the original file. A file
         *    that this would not make smaller, such as 16-bit mono at 16 kHz, is cut as it is, and so
         *    is audio with more than two channels, or two channels whose header places them anywhere
         *    but front left and front right, because the API weighs those channels by the speaker
         *    positions the header declares.
         * 2. "first_channel" keeps only the first channel of a file with more than one, so the model
         *    hears only that channel. The channel is copied exactly in the recording's sample format
         *    when that is no larger than resampling it, as it is at 16 kHz or below for every sample
         *    format but 64-bit floating point. Use it when that channel holds the speaker to judge.
         *    Mono audio is treated as by "mix". MP3 and FLAC files must be mono for this option.
         * 3. "none" cuts the audio as it is. Raw PCM must be mono with this setting.
         */
        downmixStrategy?: DownmixStrategy;
    }
}

interface ChunkOptions {
    readonly maxChunkMs: number;
    readonly startMs: number;
    readonly endMs: number | undefined;
    readonly split: ChunkSplit;
    readonly downmixStrategy: DownmixStrategy;
}

/** A chunk's place in the recording, with its data left to be copied when it is needed. */
interface PlannedChunk {
    readonly index: number;
    readonly startMs: number;
    readonly endMs: number;
    readonly build: () => Uint8Array;
}

/** A recording's chunks, with the filename and content type its upload would carry. */
export interface PlannedRecording {
    readonly filename: string | undefined;
    readonly contentType: string | undefined;
    readonly chunks: Iterable<PlannedChunk>;
}

// Positions are samples in a WAV file and frames in MP3 and FLAC files.
type Cut = [start: number, end: number];

/**
 * Splits a recording, or part of one, into chunks short enough for the Decisions API.
 *
 * `maxChunkMs` is the longest a chunk can be, and `split` decides how the recording is divided:
 *
 * 1. "even", the default, cuts the fewest chunks that fit, of equal length, so that the last chunk
 *    is not a short remainder: 10 minutes and 1 second at a `maxChunkMs` of 300000 is cut into 3
 *    chunks of about 200 seconds.
 * 2. "fixed" fills each chunk up to `maxChunkMs` where the format allows. For a WAV file,
 *    the same example gives two 5-minute chunks and one 1-second chunk.
 *
 * No chunk is empty. Cuts fall where the format allows, as described below, so `startMs` and
 * `endMs` on each chunk give where it actually starts and ends.
 *
 * The model hears audio at 16 kHz in one channel: the API resamples and mixes down every file
 * before the model hears it. A WAV file is mixed down the same way before it is cut, by default, so
 * that the chunks are smaller to upload while the model hears the same audio. `downmixStrategy`
 * describes how. MP3 and FLAC files stay compressed.
 *
 * The whole recording is read into memory, mixed down and checked before the first chunk is
 * produced, so that a file that cannot be split is rejected before any chunk is. The options are
 * checked by this call, and the file when iteration starts, so errors about the file are thrown by
 * the first `next()`. The mixdown runs on the calling thread, taking several seconds for an hour of
 * audio above 16 kHz, and pauses regularly to let other work run. Each chunk's `data` is a copy, made
 * as the chunk is produced, so keeping every chunk holds the recording in memory twice.
 *
 * Apart from the WAV mixdown `downmixStrategy` asks for, the audio is copied as it is, never decoded
 * or re-encoded, so cuts fall where the format allows:
 *
 * 1. A WAV file is cut between samples, after the mixdown. With "fixed", a cut can fall up to one
 *    sample before `startMs` plus a whole multiple of `maxChunkMs`, so the cuts stay on that grid.
 *    Each chunk is a new WAV file in the sample format of the mixed-down audio, holding only its
 *    audio; other chunks in the file, such as metadata, are left out.
 * 2. An MP3 file is cut between frames, which last 24 to 72 ms depending on the sample rate, so
 *    chunks can differ in length by a frame, and a "fixed" chunk can be up to one frame shorter
 *    than `maxChunkMs`. `startMs` and `endMs` move to the nearest frame boundary. A frame can store
 *    part of its audio data in the frames before it, and its sound continues from the frame before,
 *    so each chunk also starts with the frames its first new frame needs to decode exactly. That is
 *    usually a few frames, and up to about 2 seconds at the lowest bitrates. Those frames count
 *    toward `maxChunkMs` and repeat the end of the previous chunk, or start before `startMs`. Each
 *    chunk holds only the recording's frames; tags, and the header frame that states the whole
 *    file's length, are left out. When that header frame has a LAME tag, as files from LAME and
 *    ffmpeg do, it states the silence the encoder added at each end, which players skip. Times are
 *    then measured from where a player starts the whole file, so the first chunk starts before 0,
 *    by about 25 ms for a typical 44.1 kHz file, and the last ends where the player stops.
 *
 * 3. Native FLAC is cut at frame boundaries, without overlap or re-encoding.
 *    Each chunk has its own stream header and omits file tags.
 *    Standalone FLAC chunks can be shorter than one second. For uploads, `createChunked`
 *    and `iterCreateChunked` can choose different cuts to enforce the one-second minimum
 *    and ensure retries resume at the same frame.
 *
 * 4. Raw PCM is cut like WAV. Each chunk includes a WAV header describing its samples after
 *    mixdown. Pass `chunk.data` to `create` without `pcm` and with `downmixStrategy: "none"`.
 *
 * @param file An MP3, WAV, or FLAC file, or a `Uint8Array` of raw samples with `options.pcm`. MP3 files of MPEG-1,
 * 2 and 2.5 layer III are supported, except free format. WAV files of integer PCM (8, 16, 24 or
 * 32-bit) and floating point (32 or 64-bit) are supported, with either the basic or the extensible
 * WAV header. A stream is read from where it is to its end. `{ path }` needs file system access,
 * which browsers do not have.
 * @param options How to cut the recording.
 * @returns The chunks in order. Their times are measured from the start of the recording, not from
 * `startMs`.
 *
 * @throws {TypeError} From this call, if `maxChunkMs`, `startMs` or `endMs` is not a safe integer, or
 * `file` is a string, which is not read as a path.
 * @throws {RangeError} From this call, if `split` is not "even" or "fixed", `downmixStrategy` is not
 * "mix", "first_channel" or "none", `maxChunkMs` is out of range, or `startMs` and `endMs` do not
 * select a range. From iteration, if `startMs` and `endMs` do
 * not select audio within the recording, `maxChunkMs` is too long with "fixed" for a WAV or FLAC chunk to
 * fit the API's size limit, too short for a FLAC frame, or too short for an MP3 chunk to hold a new
 * frame and the frames it needs.
 * @throws {UnsupportedAudioError} From iteration, if the recording is empty or not a file this helper supports, such
 * as a compressed WAV or RF64 file, or if `downmixStrategy` is "first_channel" and the recording is
 * a multichannel MP3 or FLAC file. Any damage to an MP3 file is found before the first chunk, so no
 * chunk is produced from a file that cannot be read to the end.
 *
 * @example
 * import { iterAudioChunks } from "@humeai/audio-decisions/audio-helpers";
 *
 * for await (const chunk of iterAudioChunks({ path: "call.wav" }, { maxChunkMs: 60_000 })) {
 *     console.log(chunk.index, chunk.startMs, chunk.endMs, chunk.data.length);
 * }
 */
export function iterAudioChunks(
    file: Uploadable,
    options: iterAudioChunks.Options,
): AsyncGenerator<AudioChunk, void, undefined> {
    return produceChunks(prepareChunks(file, options, "standalone"));
}

async function* produceChunks(
    planRecording: () => Promise<PlannedRecording>,
): AsyncGenerator<AudioChunk, void, undefined> {
    for (const chunk of (await planRecording()).chunks) {
        yield { index: chunk.index, startMs: chunk.startMs, endMs: chunk.endMs, data: chunk.build() };
    }
}

/**
 * Checks `options` and `file`, and returns a function that reads the file, mixes it down and plans
 * the chunks `iterAudioChunks` gives, without copying any chunk's data. The function rejects with a
 * DecisionsError if `signal` aborts during the mixdown.
 */
export function prepareChunks(
    file: Uploadable,
    options: iterAudioChunks.Options,
    destination: "standalone" | "upload",
): (signal?: AbortSignal) => Promise<PlannedRecording> {
    const checked = checkChunkOptions(options);
    const { pcm } = options;
    if (pcm !== undefined) {
        return async (signal) => {
            const { data, wav, filename, contentType } = await preparePcm(file, pcm, checked.downmixStrategy, signal);
            // Only the uploader can carry the PCM format in the multipart content type.
            if (destination === "standalone") {
                return { filename: "audio.wav", contentType: "audio/wav", chunks: wavChunks(data, wav, checked) };
            }
            return { filename, contentType, chunks: wavChunks(data, wav, checked, !wav.isFloat) };
        };
    }
    checkFile(file);
    // A generator that read the file itself would keep the recording in memory for the whole job, even
    // after a WAV file is mixed down into a smaller copy.
    return async (signal) => {
        const { data, filename, contentType } = await readFile(file);
        return { filename, contentType, chunks: await planAudioChunks(data, checked, destination, signal) };
    };
}

function checkChunkOptions(options: iterAudioChunks.Options): ChunkOptions {
    const split = checkChoice("split", options.split === undefined ? "even" : options.split, SPLITS);
    const downmixStrategy = checkDownmixStrategy(options.downmixStrategy);
    const maxChunkMs = checkInteger("maxChunkMs", options.maxChunkMs);
    if (maxChunkMs < 1 || maxChunkMs > MAX_CHUNK_MS) {
        throw new RangeError(`maxChunkMs must be between 1 and ${MAX_CHUNK_MS}, got ${maxChunkMs}.`);
    }
    const startMs = options.startMs === undefined ? 0 : checkInteger("startMs", options.startMs);
    if (startMs < 0) {
        throw new RangeError(`startMs must not be negative, got ${startMs}.`);
    }
    const endMs = options.endMs === undefined ? undefined : checkInteger("endMs", options.endMs);
    if (endMs !== undefined && endMs <= startMs) {
        throw new RangeError(`endMs must be greater than startMs, got ${endMs}.`);
    }
    return { maxChunkMs, startMs, endMs, split, downmixStrategy };
}

async function planAudioChunks(
    data: Uint8Array,
    options: ChunkOptions,
    destination: "standalone" | "upload",
    signal: AbortSignal | undefined,
): Promise<Iterable<PlannedChunk>> {
    if (isWav(data)) {
        const wav = parseWav(data);
        const mixed = (await downmixWav(data, wav, options.downmixStrategy, signal)) ?? { data, wav };
        return wavChunks(mixed.data, mixed.wav, options);
    }
    const offset = flacOffset(data);
    if (offset !== undefined) {
        checkSentAsIs(options.downmixStrategy, "FLAC file", () => flacChannels(data, offset));
        return flacChunks(parseFlac(data, offset), options, destination);
    }
    if (isMp3(data)) {
        const mp3 = parseMp3(data);
        checkSentAsIs(options.downmixStrategy, "MP3 file", () => mp3.channels);
        return mp3Chunks(data, mp3, options);
    }
    throw new UnsupportedAudioError("Unsupported audio format. Only MP3, WAV and FLAC files can be split into chunks.");
}

/** The first and last positions of the range `startMs` and `endMs` select from `length` positions. */
function selectRange(
    length: number,
    msAt: (position: number) => number,
    positionAt: (ms: number) => number,
    startMs: number,
    endMs: number | undefined,
): Cut {
    if (length === 0) {
        throw new UnsupportedAudioError("The audio is empty.");
    }
    // The longest range allowed ends at the duration that the final chunk reports.
    // A recording shorter than half a millisecond has a duration of 0 ms but still starts at 0.
    const durationMs = msAt(length);
    if (startMs > 0 && startMs >= durationMs) {
        throw new RangeError(`startMs must be less than the recording's duration of ${durationMs} ms, got ${startMs}.`);
    }
    if (endMs !== undefined && endMs > durationMs) {
        throw new RangeError(`endMs must not exceed the recording's duration of ${durationMs} ms, got ${endMs}.`);
    }
    // The duration is rounded to the millisecond, so it can fall short of the final position. An MP3
    // recording can start and end partway through a frame, so its first and last frames are kept whole.
    const first = startMs === 0 ? 0 : positionAt(startMs);
    const last = endMs === undefined || endMs >= durationMs ? length : Math.min(positionAt(endMs), length);
    return [first, last];
}

function wavChunks(
    data: Uint8Array,
    wav: WavAudio,
    { maxChunkMs, startMs, endMs, split }: ChunkOptions,
    raw = false,
): Iterable<PlannedChunk> {
    const msAt = (sample: number) => toMs(sample, wav.sampleRate);
    const [first, last] = selectRange(wav.sampleCount, msAt, (ms) => toSample(ms, wav.sampleRate), startMs, endMs);
    // When maxChunkMs is not a whole number of samples, a chunk can be up to one sample longer.
    const longest = ceilDiv(maxChunkMs * wav.sampleRate, 1000);
    const fitting = wavSamplesThatFit(wav);
    let cuts: Iterable<Cut>;
    if (split === "even") {
        cuts = evenWavCuts(first, last, Math.min(longest, fitting));
    } else {
        checkWavSize(wav, Math.min(longest, last - first), fitting);
        cuts = fixedWavCuts(wav, maxChunkMs, startMs, first, last);
    }
    return plan(cuts, msAt, (start, end) =>
        raw ? data.slice(start * wav.frameBytes, end * wav.frameBytes) : wavChunk(data, wav, start, end),
    );
}

function wavSamplesThatFit(wav: WavAudio): number {
    // An MP3 chunk needs no such limit: at the highest bitrate, 5 minutes of MP3 is about 12 MB.
    // The header holds the RIFF, fmt and data chunk headers, and the data can need a padding byte.
    const headerBytes = 28 + wav.fmt.length + 1;
    return floorDiv(MAX_CHUNK_BYTES - headerBytes, wav.frameBytes);
}

function checkWavSize(wav: WavAudio, longest: number, fitting: number): void {
    if (longest <= fitting) {
        return;
    }
    const fittingMs = floorDiv(fitting * 1000, wav.sampleRate);
    throw new RangeError(
        `maxChunkMs must be at most ${fittingMs} for this WAV file with split="fixed", so that the request for` +
            ` each chunk fits within the API limit of ${MAX_REQUEST_BYTES.toLocaleString("en-US")} bytes.` +
            ` split="even" cuts shorter chunks that fit instead, and mono or stereo audio mixed down with` +
            ` downmixStrategy="mix" fits 5-minute chunks.`,
    );
}

function flacChunks(
    { samples, offsets, sampleRate, chunk }: FlacAudio,
    { maxChunkMs, startMs, endMs, split }: ChunkOptions,
    destination: "standalone" | "upload",
): Iterable<PlannedChunk> {
    const msAt = (i: number) => toMs(samples[i], sampleRate);
    function nearest(ms: number, start = 0): number {
        const distance = (i: number) => Math.abs(samples[i] * 1000 - ms * sampleRate);
        let i = start;
        while (i + 1 < samples.length && distance(i + 1) < distance(i)) i++;
        return i;
    }
    const [first, last] = selectRange(samples.length - 1, msAt, nearest, startMs, endMs);
    if (first >= last) throw new RangeError("The selected range must contain at least one FLAC frame.");
    const longest = toSample(maxChunkMs, sampleRate);
    const fits = (start: number, end: number) => offsets[end] - offsets[start] + HEADER_BYTES <= MAX_CHUNK_BYTES;
    // A retry must select the same frame from its rounded millisecond timestamp.
    const canCut = (i: number) => destination === "standalone" || i === last || nearest(msAt(i), i - 1) === i;
    const cuts = [first];
    let previousEnd = first;
    for (let end = first + 1; end <= last; end++) {
        if (!canCut(end)) continue;
        if (samples[end] - samples[previousEnd] > longest) {
            throw new RangeError("maxChunkMs is shorter than a FLAC frame or the gap between resumable cuts.");
        }
        if (!fits(previousEnd, end)) throw new RangeError("FLAC frames between cuts exceed the upload size limit.");
        const start = cuts[cuts.length - 1];
        if (samples[end] - samples[start] > longest) {
            cuts.push(previousEnd);
        } else if (!fits(start, end)) {
            if (split === "fixed") throw new RangeError("FLAC chunk exceeds the upload size limit. Reduce maxChunkMs.");
            cuts.push(previousEnd);
        }
        previousEnd = end;
    }
    cuts.push(last);

    // Full chunks give the minimum count. Move cuts left toward equal durations
    // only while the chunk to their right still fits both limits.
    if (split === "even") {
        for (let i = cuts.length - 2; i > 0; i--) {
            const right = cuts[i + 1];
            const target = samples[right] - roundDiv(samples[right] - samples[first], i + 1);
            for (let prev = cuts[i] - 1; prev > cuts[i - 1]; prev--) {
                if (!canCut(prev)) continue;
                if (
                    Math.abs(samples[prev] - target) >= Math.abs(samples[cuts[i]] - target) ||
                    samples[right] - samples[prev] > longest ||
                    !fits(prev, right)
                )
                    break;
                cuts[i] = prev;
            }
        }
    }
    // Keep earlier fixed cuts intact. Give a short tail just enough whole frames to upload.
    const tail = cuts.length - 2;
    if (destination === "upload" && split === "fixed" && tail > 0 && samples[last] - samples[cuts[tail]] < sampleRate) {
        for (let cut = cuts[tail] - 1; cut > cuts[tail - 1]; cut--) {
            if (samples[last] - samples[cut] >= sampleRate && canCut(cut)) {
                if (samples[last] - samples[cut] <= longest && fits(cut, last)) cuts[tail] = cut;
                break;
            }
        }
    }
    // Standalone clips can be shorter than the API's one-second minimum.
    if (destination === "upload" && cuts.some((end, i) => i > 0 && samples[end] - samples[cuts[i - 1]] < sampleRate)) {
        if (split === "fixed") {
            throw new RangeError('A fixed FLAC chunk is under one second. Try split="even" or adjust maxChunkMs.');
        }

        // Frame rounding left a short chunk. For each end, remember the earliest reachable
        // start that fits both caps. A later start can only make the chunk shorter.
        const previous = new Int32Array(last + 1).fill(-1);
        previous[first] = first;
        let start = first;
        for (let end = first + 1; end <= last; end++) {
            if (!canCut(end)) continue;
            while (
                start < end &&
                (previous[start] < 0 || samples[end] - samples[start] > longest || !fits(start, end))
            ) {
                start++;
            }
            if (samples[end] - samples[start] >= sampleRate) previous[end] = start;
        }
        if (previous[last] < 0) {
            throw new RangeError(
                "FLAC uploads need at least one second per chunk. Increase maxChunkMs or extend the range.",
            );
        }
        cuts.length = 0;
        for (let end = last; end > first; end = previous[end]) cuts.push(end);
        cuts.push(first);
        cuts.reverse();
    }
    return plan(
        cuts.slice(1).map((end, i): Cut => [cuts[i], end]),
        msAt,
        chunk,
    );
}

function mp3Chunks(
    data: Uint8Array,
    mp3: Mp3Audio,
    { maxChunkMs, startMs, endMs, split }: ChunkOptions,
): Iterable<PlannedChunk> {
    const msAt = (frame: number) => mp3TimeMs(mp3, frame);
    const [first, last] = selectRange(mp3.frameCount, msAt, (ms) => frameAt(mp3, ms), startMs, endMs);
    // Rounding down keeps every chunk within maxChunkMs, so a maxChunkMs of 300000 stays within the
    // API's limit.
    const framesPerChunk = floorDiv(maxChunkMs * mp3.sampleRate, 1000 * mp3.samplesPerFrame);
    const frameMs = framesMs(mp3, 1);
    if (framesPerChunk === 0) {
        throw new RangeError(`maxChunkMs must be at least ${frameMs} ms, the length of one frame of this MP3 file.`);
    }
    if (last <= first) {
        throw new RangeError(
            `startMs and endMs must be at least ${frameMs} ms apart, the length of one frame of this MP3 file.`,
        );
    }
    // A chunk that could hold only the frames needed before its first new frame would never advance.
    // Filling fails only when this check does, which also rejects a maxChunkMs that happens to work
    // for this range's cuts but not for every frame in it.
    let neededBefore = 0;
    for (let frame = first; frame < last; frame++) {
        neededBefore = Math.max(neededBefore, framesNeededBefore(mp3, frame));
    }
    const filled = fillMp3Chunks(mp3, framesPerChunk, first, last);
    if (filled === undefined || framesPerChunk <= neededBefore) {
        throw new RangeError(
            `maxChunkMs must be at least ${framesMs(mp3, neededBefore + 1)} ms for this MP3 file. Its frames` +
                ` need up to ${neededBefore} frames before them to decode, and a chunk must hold those along with` +
                " at least one new frame.",
        );
    }
    const cuts = split === "even" ? evenMp3Cuts(mp3, filled, framesPerChunk, first, last) : filled;
    return plan(cuts, msAt, (start, end) => mp3Chunk(data, mp3, start, end));
}

function frameAt(mp3: Mp3Audio, ms: number): number {
    // Times given by the caller are often ones a chunk reported, which are rounded to the
    // millisecond, so they move to the nearest frame boundary rather than the one before.
    return roundDiv(ms * mp3.sampleRate + 1000 * mp3.leadingSamples, 1000 * mp3.samplesPerFrame);
}

function framesMs(mp3: Mp3Audio, frames: number): number {
    return ceilDiv(frames * mp3.samplesPerFrame * 1000, mp3.sampleRate);
}

function mp3TimeMs(mp3: Mp3Audio, frame: number): number {
    // Times are measured from where a player starts the recording, after the samples the encoder and
    // decoder add, so the first chunk can start before 0 ms. The player also stops before the
    // samples added at the end.
    return toMs(Math.min(frame * mp3.samplesPerFrame, mp3.endSample) - mp3.leadingSamples, mp3.sampleRate);
}

function evenMp3Cuts(mp3: Mp3Audio, filled: Cut[], framesPerChunk: number, first: number, last: number): Cut[] {
    // Filling every chunk gives the fewest chunks but can leave a short last chunk. The shortest
    // chunk length that needs no more chunks than that shares the frames out evenly instead.
    let cuts = filled;
    let low = 1;
    let high = framesPerChunk;
    while (low < high) {
        const middle = Math.floor((low + high) / 2);
        const shorter = fillMp3Chunks(mp3, middle, first, last);
        if (shorter !== undefined && shorter.length <= cuts.length) {
            cuts = shorter;
            high = middle;
        } else {
            low = middle + 1;
        }
    }
    return cuts;
}

/** Cuts chunks of `framesPerChunk` frames, or undefined when a chunk cannot hold a new frame. */
function fillMp3Chunks(mp3: Mp3Audio, framesPerChunk: number, first: number, last: number): Cut[] | undefined {
    const cuts: Cut[] = [];
    let next = first;
    while (next < last) {
        // Without the frames before it, the first new frame decodes wrongly. They repeat the end of
        // the previous chunk.
        const start = next - framesNeededBefore(mp3, next);
        if (start + framesPerChunk <= next) {
            return undefined;
        }
        const end = Math.min(start + framesPerChunk, last);
        cuts.push([start, end]);
        next = end;
    }
    return cuts;
}

function* evenWavCuts(first: number, last: number, longest: number): Generator<Cut> {
    const length = last - first;
    const count = ceilDiv(length, longest);
    // Chunk i starts at first + floor(length * i / count). That product can pass
    // Number.MAX_SAFE_INTEGER, so the cuts are stepped by the quotient and carry the remainder.
    const step = floorDiv(length, count);
    const extra = length - step * count;
    let start = first;
    let remainder = 0;
    for (let index = 0; index < count; index++) {
        let end = start + step;
        remainder += extra;
        if (remainder >= count) {
            remainder -= count;
            end += 1;
        }
        yield [start, end];
        start = end;
    }
}

function* fixedWavCuts(
    wav: WavAudio,
    maxChunkMs: number,
    startMs: number,
    first: number,
    last: number,
): Generator<Cut> {
    let start = first;
    let index = 0;
    while (start < last) {
        // Each cut is computed from startMs rather than from the previous cut, so rounding does not
        // accumulate.
        const end = Math.min(toSample(startMs + (index + 1) * maxChunkMs, wav.sampleRate), last);
        yield [start, end];
        index += 1;
        start = end;
    }
}

function* plan(
    cuts: Iterable<Cut>,
    msAt: (position: number) => number,
    build: (start: number, end: number) => Uint8Array,
): Generator<PlannedChunk> {
    let index = 0;
    for (const [start, end] of cuts) {
        yield { index, startMs: msAt(start), endMs: msAt(end), build: () => build(start, end) };
        index += 1;
    }
}

function toSample(ms: number, sampleRate: number): number {
    return floorDiv(ms * sampleRate, 1000);
}

function toMs(sample: number, sampleRate: number): number {
    return roundDiv(sample * 1000, sampleRate);
}
