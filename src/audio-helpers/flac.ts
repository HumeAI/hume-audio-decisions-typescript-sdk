// Maintained by hand and listed in .fernignore, so SDK regeneration leaves it in place.

import { dataView, hasBytes } from "./bytes.js";
import { UnsupportedAudioError } from "./errors.js";
import { skipId3v2 } from "./mp3.js";

// Native FLAC (RFC 9639 sections 8 and 9). Keep the compressed subframes, replacing
// only the metadata, frame/sample numbers and the checksums that cover them.
export const HEADER_BYTES: number = 42; // fLaC + the mandatory STREAMINFO block

export function flacOffset(data: Uint8Array): number | undefined {
    const offset = skipId3v2(data);
    return hasBytes(data, offset, "fLaC") ? offset : undefined;
}

function crcTable(bits: number, polynomial: number): Uint16Array {
    return Uint16Array.from({ length: 256 }, (_, byte) => {
        let value = byte << (bits - 8);
        for (let i = 0; i < 8; i++) {
            value <<= 1;
            if (value & (1 << bits)) value ^= polynomial;
        }
        return value;
    });
}

const HEADER_CRC = crcTable(8, 0x107);
const FRAME_CRC = crcTable(16, 0x18005);

function crc8(data: Uint8Array, start: number, end: number): number {
    let crc = 0;
    for (let i = start; i < end; i++) crc = HEADER_CRC[crc ^ data[i]];
    return crc;
}

function crc16(data: Uint8Array, start: number, end: number): number {
    let crc = 0;
    for (let i = start; i < end; i++) crc = ((crc & 255) << 8) ^ FRAME_CRC[(crc >> 8) ^ data[i]];
    return crc;
}

// FLAC extends UTF-8's integer coding to 36 bits.
function codedNumber(value: number): number[] {
    if (value < 128) return [value];
    const tail: number[] = [];
    while (value >= 1 << (6 - tail.length)) {
        tail.unshift(0x80 | (value & 63));
        value = Math.floor(value / 64);
    }
    return [(256 - (128 >> tail.length)) | value, ...tail];
}

function blockSize(code: number, view: DataView, extra: number): number {
    if (code === 1) return 192;
    if (code <= 5) return 576 << (code - 2);
    if (code === 6) return view.getUint8(extra) + 1;
    if (code === 7) return view.getUint16(extra) + 1;
    return 256 << (code - 8);
}

// Sync bytes and even a valid CRC can occur inside samples. Walk the subframes
// (RFC 9639 section 9.2) without decoding the audio to locate the real footer.
function frameEnd(data: Uint8Array, start: number, size: number, depth: number, assignment: number): number {
    let pos = start * 8;
    function read(width: number): number {
        if (pos + width > data.length * 8) throw new UnsupportedAudioError("Truncated FLAC subframe.");
        let value = 0;
        for (let i = 0; i < width; i++, pos++) {
            value = (value << 1) | ((data[Math.floor(pos / 8)] >> (7 - (pos % 8))) & 1);
        }
        return value;
    }

    function readWord(index: number): number {
        if (index >= data.length) throw new UnsupportedAudioError("Truncated FLAC subframe.");
        // A final byte can finish the code even if the frame CRC is missing.
        return (data[index] << 8) | (data[index + 1] ?? 0);
    }

    function skipRice(count: number, rice: number): number {
        const startBit = pos;
        let index = Math.floor(pos / 8);
        let offset = pos % 8;
        for (let j = 0; j < count; j++) {
            let word = readWord(index) & (0xffff >> offset);
            while (!word) {
                index += 2;
                word = readWord(index);
            }
            // Ignore the high 16 zero bits and include the terminating 1.
            offset = Math.clz32(word) - 16 + 1 + rice;
            index += offset >> 3;
            offset &= 7;
        }
        pos = index * 8 + offset;
        return pos - startBit;
    }

    function skipSubframe(bits: number): void {
        const header = read(8);
        const kind = header >> 1;
        if (header & 1) bits -= skipRice(1, 0); // Wasted low bits.
        if (bits <= 0) throw new UnsupportedAudioError("Invalid FLAC subframe depth.");
        if (kind === 0 || kind === 1) {
            pos += kind === 0 ? bits : size * bits; // Constant or verbatim.
            return;
        }
        let order: number;
        if (kind >= 8 && kind <= 12) {
            order = kind - 8; // Fixed predictor.
        } else if (kind >= 32 && kind <= 63) {
            order = kind - 31; // Linear predictor.
        } else {
            throw new UnsupportedAudioError("Invalid FLAC subframe type.");
        }
        pos += order * bits;
        if (kind >= 32) {
            const precision = read(4) + 1;
            if (precision === 16 || read(5) >= 16) throw new UnsupportedAudioError("Invalid FLAC predictor.");
            pos += order * precision;
        }

        // The first partition omits the predictor's warm-up samples.
        const width = 4 + read(2);
        const partitions = 1 << read(4);
        const length = size / partitions;
        if (width > 5 || !Number.isInteger(length) || length <= order) {
            throw new UnsupportedAudioError("Invalid FLAC residual coding.");
        }
        for (let i = 0; i < partitions; i++) {
            const count = i === 0 ? length - order : length;
            const rice = read(width);
            if (rice === (1 << width) - 1) {
                const rawBits = read(5);
                pos += count * rawBits;
            } else {
                skipRice(count, rice);
            }
        }
    }

    const channels = assignment < 8 ? assignment + 1 : 2;
    // The difference channel in stereo needs one extra bit.
    const side = [1, 0, 1][assignment - 8]; // Left/side, side/right, mid/side.
    for (let channel = 0; channel < channels; channel++) {
        skipSubframe(channel === side ? depth + 1 : depth);
    }
    if (read((8 - (pos % 8)) % 8)) throw new UnsupportedAudioError("Invalid FLAC padding.");
    return pos / 8 + 2; // Include the CRC-16.
}

export interface FlacAudio {
    readonly sampleRate: number;
    readonly offsets: number[];
    readonly samples: number[];
    readonly chunk: (first: number, last: number) => Uint8Array;
}

export function flacChannels(data: Uint8Array, offset: number): number {
    if (data.length - offset < HEADER_BYTES || (dataView(data).getUint32(offset + 4) & 0x7fffffff) !== 34) {
        throw new UnsupportedAudioError("Invalid FLAC STREAMINFO block.");
    }
    return 1 + ((data[offset + 20] >> 1) & 7);
}

export function parseFlac(source: Uint8Array, offset: number): FlacAudio {
    let data = source.subarray(offset);
    const view = dataView(data);
    const channels = flacChannels(data, 0);
    const minBlock = view.getUint16(8);
    const maxBlock = view.getUint16(10);
    const sampleRate = view.getUint32(18) >>> 12;
    const depth = 1 + ((data[20] & 1) << 4) + (data[21] >> 4);
    if (depth < 4) throw new UnsupportedAudioError("Invalid FLAC bit depth.");
    const total = (data[21] & 15) * 2 ** 32 + view.getUint32(22);
    if (!sampleRate) throw new UnsupportedAudioError("Invalid FLAC sample rate.");
    let pos = 4;
    for (;;) {
        if (pos + 4 > data.length || (data[pos] & 127) === 127) {
            throw new UnsupportedAudioError("Invalid FLAC metadata.");
        }
        const final = data[pos] & 128;
        pos += 4 + (view.getUint32(pos) & 0xffffff);
        if (final) break;
    }
    if (pos + 8 > data.length || (view.getUint16(pos) & 0xfffe) !== 0xfff8) {
        throw new UnsupportedAudioError("Missing FLAC audio frames.");
    }

    const sync = data[pos + 1];
    if (minBlock < 16 || minBlock > maxBlock || (sync === 0xf9) !== (minBlock !== maxBlock)) {
        throw new UnsupportedAudioError("Invalid FLAC STREAMINFO block sizes.");
    }
    const offsets = [pos];
    const samples = [0];
    const headerEnds: number[] = [];
    const numberAt = (i: number, first: number) => codedNumber(sync === 0xf9 ? samples[i] - samples[first] : i - first);
    const rates = [sampleRate, 88200, 176400, 192000, 8000, 16000, 22050, 24000, 32000, 44100, 48000, 96000];
    const depths = [depth, 8, 12, 0, 16, 20, 24, 32];
    while (pos < data.length) {
        if (data[pos] !== 255 || data[pos + 1] !== sync) throw new UnsupportedAudioError("Invalid FLAC frame sync.");
        const number = numberAt(headerEnds.length, 0);
        const extra = pos + 4 + number.length;
        if (extra + 3 > data.length || number.some((byte, i) => data[pos + 4 + i] !== byte)) {
            throw new UnsupportedAudioError("Invalid FLAC frame number.");
        }
        const block = data[pos + 2] >> 4;
        const frequency = data[pos + 2] & 15;
        const assignment = data[pos + 3] >> 4;
        const frameChannels = assignment < 8 ? assignment + 1 : 2;
        if (!block || frequency === 15 || assignment > 10 || data[pos + 3] & 1 || frameChannels !== channels) {
            throw new UnsupportedAudioError("Invalid FLAC frame header.");
        }
        const rateStart = extra + (block === 6 || block === 7 ? block - 5 : 0);
        const headerEnd = rateStart + (frequency === 12 ? 1 : frequency >= 13 ? 2 : 0);
        if (headerEnd + 5 > data.length || crc8(data, pos, headerEnd) !== data[headerEnd]) {
            throw new UnsupportedAudioError("Invalid FLAC header checksum.");
        }
        let frameRate = rates[frequency];
        if (frequency === 12) frameRate = data[rateStart] * 1000;
        if (frequency >= 13) frameRate = view.getUint16(rateStart) * (frequency === 14 ? 10 : 1);
        if (frameRate !== sampleRate) {
            throw new UnsupportedAudioError("FLAC frame sample rate does not match STREAMINFO.");
        }
        if (depths[(data[pos + 3] >> 1) & 7] !== depth) {
            throw new UnsupportedAudioError("FLAC frame bit depth does not match STREAMINFO.");
        }
        const size = blockSize(block, view, extra);
        const count = samples[samples.length - 1] + size;
        if (count > 0xfffffffff) throw new UnsupportedAudioError("Invalid FLAC sample count.");
        const end = frameEnd(data, headerEnd + 1, size, depth, assignment);
        if (end > data.length || crc16(data, pos, end) !== 0) {
            throw new UnsupportedAudioError("Corrupt or truncated FLAC frame.");
        }
        // Recognize padding or an ID3v1 tag only after a complete, checksum-valid frame.
        if (end < data.length && data[end] !== 0xff) {
            const tail = data.subarray(end);
            if (!(tail.length === 128 && hasBytes(tail, 0, "TAG")) && tail.some((byte) => byte !== 0)) {
                throw new UnsupportedAudioError("Unexpected data after a FLAC frame.");
            }
            data = data.subarray(0, end);
        }
        // Only the final block may be shorter than the declared minimum.
        if (size > maxBlock || (size < minBlock && end !== data.length)) {
            throw new UnsupportedAudioError("FLAC block size does not match STREAMINFO.");
        }
        headerEnds.push(headerEnd);
        samples.push(count);
        pos = end;
        offsets.push(pos);
    }
    if (total && total !== samples[samples.length - 1]) {
        throw new UnsupportedAudioError("FLAC sample count does not match the recording.");
    }

    function chunk(first: number, last: number): Uint8Array {
        // Rebasing numbers can only shorten the frames.
        const out = new Uint8Array(HEADER_BYTES + offsets[last] - offsets[first]);
        const output = dataView(out);
        out.set(data.subarray(0, HEADER_BYTES));
        out[4] = 0x80; // STREAMINFO is now the last metadata block.
        out.fill(0, 12, 18); // Frame byte sizes and the original MD5 no longer apply.
        out.fill(0, 26, 42);
        const count = samples[last] - samples[first];
        out[21] = (out[21] & 0xf0) | Math.floor(count / 2 ** 32);
        output.setUint32(22, count);
        if (first === 0) {
            // The first chunk keeps the original numbering and checksums.
            out.set(data.subarray(offsets[0], offsets[last]), HEADER_BYTES);
            return out;
        }
        let cursor = HEADER_BYTES;
        for (let i = first; i < last; i++) {
            const frame = cursor;
            const start = offsets[i];
            out.set(data.subarray(start, start + 4), cursor);
            cursor += 4;
            const number = numberAt(i, first);
            out.set(number, cursor);
            cursor += number.length;
            const extra = data.subarray(start + 4 + numberAt(i, 0).length, headerEnds[i]);
            out.set(extra, cursor);
            cursor += extra.length;
            out[cursor] = crc8(out, frame, cursor);
            cursor++;
            const body = data.subarray(headerEnds[i] + 1, offsets[i + 1] - 2);
            out.set(body, cursor);
            cursor += body.length;
            output.setUint16(cursor, crc16(out, frame, cursor));
            cursor += 2;
        }
        return out.subarray(0, cursor);
    }
    return { sampleRate, offsets, samples, chunk };
}
