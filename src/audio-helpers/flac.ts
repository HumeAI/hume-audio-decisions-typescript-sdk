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

export interface FlacAudio {
    readonly sampleRate: number;
    readonly channels: number;
    readonly offsets: number[];
    readonly samples: number[];
    readonly chunk: (first: number, last: number) => Uint8Array;
}

export function parseFlac(source: Uint8Array, offset: number): FlacAudio {
    const data = source.subarray(offset);
    const view = dataView(data);
    if (data.length < HEADER_BYTES || (view.getUint32(4) & 0x7fffffff) !== 34) {
        throw new UnsupportedAudioError("Invalid FLAC STREAMINFO block.");
    }
    const sampleRate = view.getUint32(18) >>> 12;
    const channels = 1 + ((data[20] >> 1) & 7);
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
    const offsets = [pos];
    const samples = [0];
    const headerEnds: number[] = [];
    const numberAt = (i: number, first: number) => codedNumber(sync === 0xf9 ? samples[i] - samples[first] : i - first);
    while (pos < data.length) {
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
        const headerEnd =
            extra + (block === 6 || block === 7 ? block - 5 : 0) + (frequency === 12 ? 1 : frequency >= 13 ? 2 : 0);
        if (headerEnd + 5 > data.length || crc8(data, pos, headerEnd) !== data[headerEnd]) {
            throw new UnsupportedAudioError("Invalid FLAC header checksum.");
        }
        const count = samples[samples.length - 1] + blockSize(block, view, extra);
        if (count > 0xfffffffff) throw new UnsupportedAudioError("Invalid FLAC sample count.");
        headerEnds.push(headerEnd);
        samples.push(count);

        // Sync bytes can also occur in compressed audio. A boundary must end a complete frame.
        let crc = 0;
        while (pos < data.length) {
            if (pos >= headerEnd + 5 && crc === 0 && data[pos] === 255 && data[pos + 1] === sync) break;
            crc = ((crc & 255) << 8) ^ FRAME_CRC[(crc >> 8) ^ data[pos++]];
        }
        if (crc !== 0) throw new UnsupportedAudioError("Corrupt or truncated FLAC frame.");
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
            let crc = 0;
            for (let j = frame; j < cursor; j++) crc = ((crc & 255) << 8) ^ FRAME_CRC[(crc >> 8) ^ out[j]];
            output.setUint16(cursor, crc);
            cursor += 2;
        }
        return out.subarray(0, cursor);
    }
    return { sampleRate, channels, offsets, samples, chunk };
}
