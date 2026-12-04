import assert from 'node:assert/strict';
import test from 'node:test';
import { bluetoothChunk, createChunkWriter, createLineReader } from '../src/bluetooth.mjs';
import { frame, grid } from '../src/model.mjs';
import {
  checksum, decodeName, decodePresetFile, deletePreset, encodeName, fitName, listPresets, packPixels,
  presetReadUnsupported, presetsUnsupported, readPreset, renamePreset, sendFrames, sendPreset, showPreset,
} from '../src/serial.mjs';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// A LED64/4 board that parses a byte stream, so it works with whole packets and BLE chunks alike.
// Builds the receiver's preset files: a still, or an animation with the header byte 7 format.
function stillFile(brightness, crc, payload) {
  const file = new Uint8Array(6 + payload.length);
  file.set([brightness, 0]);
  new DataView(file.buffer).setUint32(2, parseInt(crc, 16), true);
  file.set(payload, 6);
  return file;
}

function animationFile(draft) {
  const format = draft.bits === 24 ? 2 : 0;
  const parts = [Uint8Array.from([76, 69, 68, 50, draft.count, draft.brightness, 0, format])];
  for (const [index, payload] of draft.payloads.entries()) {
    const head = format === 2 ? 4 : 2;
    const record = new Uint8Array(head + payload.length);
    const view = new DataView(record.buffer);
    view.setUint16(0, draft.frames[index], true);
    if (format === 2) view.setUint16(2, payload.length, true);
    record.set(payload, head);
    parts.push(record);
  }
  const file = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    file.set(part, offset);
    offset += part.length;
  }
  return file;
}

function fakeBoard({ answer, trueColor = false, runLength = false, readable = true } = {}) {
  const board = { commands: [], replies: [], slots: Array(8).fill(null), active: 0, payloads: [] };
  let buffer = new Uint8Array();
  let waiting;
  let draft;
  const frameBytes = () => (draft?.bits === 24 ? 12288 : 8192);
  const reply = line => board.replies.push(line);
  function handle(line, payload) {
    board.commands.push(line);
    const override = answer?.(line);
    if (override) return reply(override);
    const [version, command, ...args] = line.split(' ');
    if (version !== 'LED64/4') return reply('LED64/1 ERROR COMMAND');
    switch (command) {
      case 'PING': return reply(`LED64/4 READY 64 64 8 ${board.active}`);
      case 'LIST': {
        const filled = board.slots.filter(Boolean);
        for (const slot of filled) {
          reply(`LED64/4 SLOT ${slot.slot} ${slot.frames > 1 ? 'ANIM' : 'STILL'} ${slot.frames} ${slot.name}`);
        }
        return reply(`LED64/4 END ${filled.length}`);
      }
      case 'SHOW': {
        const slot = Number(args[0]);
        if (slot && !board.slots[slot - 1]) return reply('LED64/4 ERROR EMPTY');
        board.active = slot;
        return reply(`LED64/4 SHOWING ${slot}`);
      }
      case 'DELETE':
        board.slots[Number(args[0]) - 1] = null;
        return reply(`LED64/4 DELETED ${args[0]}`);
      case 'NAME':
        board.slots[Number(args[0]) - 1].name = args[1];
        return reply(`LED64/4 NAMED ${args[0]}`);
      case 'STILL':
        assert.equal(payload.length, 12288);
        assert.equal(checksum(payload), args[1]);
        board.payloads.push(payload);
        board.slots[Number(args[0]) - 1] = {
          slot: Number(args[0]), frames: 1, name: args[4], file: stillFile(Number(args[2]), args[1], payload),
        };
        return reply(`LED64/4 OK ${args[0]} ${args[1]}`);
      case 'READ': {
        const slot = board.slots[Number(args[0]) - 1];
        if (!readable) return reply('LED64/4 ERROR COMMAND');
        if (!slot) return reply('LED64/4 ERROR EMPTY');
        const offset = Number(args[1]);
        const block = slot.file.subarray(offset, offset + 1536);
        for (let position = 0; position < block.length; position += 96) {
          reply(`LED64/4 DATA ${Buffer.from(block.subarray(position, position + 96)).toString('base64')}`);
        }
        return reply(`LED64/4 PART ${args[0]} ${offset} ${block.length} ${checksum(block)} ${slot.file.length}`);
      }
      case 'COLOR':
        if (!trueColor) return reply('LED64/4 ERROR COMMAND');
        return reply(`LED64/4 COLOR 24 12${runLength ? ' RLE' : ''}`);
      case 'BEGIN':
        draft = {
          slot: Number(args[0]), count: Number(args[1]), name: args[4], frames: [], bits: Number(args[5] ?? 16),
          brightness: Number(args[2]), payloads: [],
        };
        return reply('LED64/4 OPEN');
      case 'FRAME':
        assert.equal(payload.length, Number(args[2] ?? frameBytes()));
        assert.equal(checksum(payload), args[1]);
        draft.frames.push(Number(args[0]));
        draft.payloads.push(payload);
        board.payloads.push(payload);
        return reply(`LED64/4 STORED ${draft.frames.length}`);
      case 'COMMIT':
        assert.equal(draft.frames.length, draft.count);
        board.slots[draft.slot - 1] = {
          slot: draft.slot, frames: draft.count, name: draft.name, timing: draft.frames, file: animationFile(draft),
        };
        return reply(`LED64/4 OK ${draft.slot} ${draft.count}`);
      default:
        return reply('LED64/4 ERROR COMMAND');
    }
  }
  board.receive = bytes => {
    const joined = new Uint8Array(buffer.length + bytes.length);
    joined.set(buffer);
    joined.set(bytes, buffer.length);
    buffer = joined;
    while (true) {
      if (waiting) {
        if (buffer.length < waiting.size) return;
        const payload = buffer.slice(0, waiting.size);
        buffer = buffer.slice(waiting.size);
        const { line } = waiting;
        waiting = undefined;
        handle(line, payload);
        continue;
      }
      const newline = buffer.indexOf(10);
      if (newline < 0) return;
      const line = decoder.decode(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      const [, command] = line.split(' ');
      const size = command === 'FRAME' ? Number(line.split(' ')[4] ?? frameBytes()) : { STILL: 12288 }[command];
      if (size && line.startsWith('LED64/4 ')) waiting = { line, size };
      else handle(line);
    }
  };
  // A USB-style link: one write per packet, replies already split into lines.
  board.link = {
    async write(packet) { board.receive(packet); },
    async readLine() { return board.replies.shift() ?? null; },
  };
  return board;
}

test('encodes names as UTF-8 hex and shortens long names on a character boundary', () => {
  assert.equal(encodeName(''), '-');
  assert.equal(encodeName('Ab'), '4162');
  assert.equal(encodeName('実験'), 'E5AE9FE9A893');
  assert.equal(decodeName('e5ae9fe9a893'), '実験');
  assert.equal(decodeName('-'), '');
  assert.throws(() => decodeName('E5A'));
  const long = '準備中'.repeat(6);
  assert.deepEqual(fitName(long), { name: '準備中'.repeat(5) + '準', truncated: true });
  assert.equal(encoder.encode(fitName(long).name).length, 48);
  assert.deepEqual(fitName('a'.repeat(47) + '😀'), { name: 'a'.repeat(47), truncated: true });
  assert.deepEqual(fitName('完了'), { name: '完了', truncated: false });
  assert.throws(() => encodeName('a'.repeat(49)), /48バイト/);
});

test('lists filled slots with the active preset', async () => {
  const board = fakeBoard();
  board.active = 3;
  board.slots[0] = { slot: 1, frames: 1, name: encodeName('準備中') };
  board.slots[2] = { slot: 3, frames: 12, name: '-' };
  const result = await listPresets(board.link);
  assert.deepEqual(board.commands, ['LED64/4 PING', 'LED64/4 LIST']);
  assert.equal(result.active, 3);
  assert.equal(result.slots.length, 8);
  assert.deepEqual(result.slots[0], { slot: 1, animated: false, frames: 1, name: '準備中' });
  assert.deepEqual(result.slots[2], { slot: 3, animated: true, frames: 12, name: '' });
  assert.equal(result.slots.filter(Boolean).length, 2);
  board.active = 0;
  assert.equal((await listPresets(board.link)).active, 0);
});

test('reports firmware without presets instead of waiting for a reply', async () => {
  for (const reply of ['LED64/4 ERROR COMMAND', 'LED64/1 ERROR COMMAND']) {
    const board = fakeBoard({ answer: line => (line.endsWith('PING') ? reply : undefined) });
    await assert.rejects(listPresets(board.link), { message: presetsUnsupported });
    assert.deepEqual(board.commands, ['LED64/4 PING']);
  }
});

test('maps preset error codes to Japanese messages', async () => {
  const messages = {
    EMPTY: 'そのプリセットは空です。',
    BUSY: '別の接続で転送中です。',
    SLOT: 'プリセットの番号が正しくありません。',
  };
  for (const [code, message] of Object.entries(messages)) {
    const board = fakeBoard({ answer: line => (line.includes(' SHOW ') ? `LED64/4 ERROR ${code}` : undefined) });
    await assert.rejects(showPreset(board.link, 2), { message, cause: `LED64/4 ERROR ${code}` });
  }
  const busy = fakeBoard({ answer: line => (line.endsWith('PING') ? 'LED64/4 ERROR BUSY' : undefined) });
  await assert.rejects(showPreset(busy.link, 1), { message: '別の接続で転送中です。' });
  const live = fakeBoard({ answer: line => (line.endsWith('PING') ? 'LED64/3 ERROR LIVE' : undefined) });
  await assert.rejects(listPresets(live.link), /画面ミラーリング中/);
  await assert.rejects(showPreset(fakeBoard().link, 9), /番号/);
});

test('shows, renames and deletes slots with the documented commands', async () => {
  const board = fakeBoard();
  board.slots[1] = { slot: 2, frames: 1, name: '-' };
  assert.equal(await showPreset(board.link, 2), 2);
  assert.equal(board.active, 2);
  await showPreset(board.link, 0);
  assert.equal(board.active, 0);
  await renamePreset(board.link, 2, '完了');
  assert.equal(decodeName(board.slots[1].name), '完了');
  await renamePreset(board.link, 2, '');
  assert.equal(board.slots[1].name, '-');
  await deletePreset(board.link, 2);
  assert.equal(board.slots[1], null);
  assert.deepEqual(board.commands.filter(line => !line.endsWith('PING')), [
    'LED64/4 SHOW 2', 'LED64/4 SHOW 0', `LED64/4 NAME 2 ${encodeName('完了')}`,
    'LED64/4 NAME 2 -', 'LED64/4 DELETE 2',
  ]);
  await assert.rejects(showPreset(board.link, 2), { message: 'そのプリセットは空です。' });
});

test('stores a still as RGB888 and an animation as RGB565 with order correction and 1 ms frames', async () => {
  const red = grid(64, 64);
  red.pixels.fill(0xff0000);
  const board = fakeBoard();
  let saving = false;
  await sendPreset(board.link, 4, '準備中', [frame(red)], 32, 'BGR', undefined, { willCommit() { saving = true; } });
  assert.equal(saving, true);
  const [ping, still] = board.commands;
  assert.equal(ping, 'LED64/4 PING');
  const stillBytes = packPixels(red, false, 'BGR');
  assert.equal(still, `LED64/4 STILL 4 ${checksum(stillBytes)} 32 0 ${encodeName('準備中')}`);
  assert.deepEqual(board.payloads[0], stillBytes);
  assert.deepEqual([...board.payloads[0].slice(0, 3)], [0, 0, 255]);

  const progress = [];
  const animation = [frame(red, 1), frame(grid(64, 64), 25), frame(red, 60000)];
  await sendPreset(board.link, 5, '', animation, 64, 'RGB', (sent, total) => progress.push(`${sent}/${total}`));
  assert.deepEqual(progress, ['1/3', '2/3', '3/3']);
  assert.ok(board.commands.includes('LED64/4 BEGIN 5 3 64 0 -'));
  assert.deepEqual(board.slots[4].timing, [1, 25, 60000]);
  assert.deepEqual(board.payloads[1], packPixels(red, true, 'RGB'));
  assert.equal(board.commands.at(-1), 'LED64/4 COMMIT');
  await assert.rejects(sendPreset(board.link, 1, 'x', [frame(red, 0), frame(red)], 64, 'RGB'), /1〜60000/);
  await assert.rejects(sendPreset(board.link, 1, 'x'.repeat(49), [frame(red)], 64, 'RGB'), /48バイト/);
});

test('stopping a preset upload does not commit the draft', async () => {
  const controller = new AbortController();
  const board = fakeBoard();
  const link = {
    async write(packet) {
      await board.link.write(packet);
      if (board.commands.at(-1)?.includes(' FRAME ')) controller.abort();
    },
    readLine: board.link.readLine,
  };
  const options = { signal: controller.signal, willCommit() { assert.fail('Saving began after cancellation'); } };
  const animation = [frame(grid(64, 64)), frame(grid(64, 64))];
  await assert.rejects(sendPreset(link, 1, '', animation, 64, 'RGB', undefined, options), { name: 'AbortError' });
  assert.ok(!board.commands.includes('LED64/4 COMMIT'));
});

test('decodes notifications into lines across split UTF-8 characters', async () => {
  const reader = createLineReader();
  const bytes = encoder.encode('LED64/4 READY 64 64 8 0\r\n日本語\nLED64');
  reader.push(bytes.slice(0, 10));
  reader.push(bytes.slice(10, 27));
  reader.push(bytes.slice(27, 29));
  assert.equal(await reader.readLine(10), 'LED64/4 READY 64 64 8 0');
  const pending = reader.readLine(1000);
  reader.push(bytes.slice(29));
  assert.equal(await pending, '日本語');
  assert.equal(await reader.readLine(5), null);
  reader.push(encoder.encode('/4 END 0\n'));
  assert.equal(await reader.readLine(5), 'LED64/4 END 0');
  reader.push(encoder.encode('stale\n'));
  reader.clear();
  assert.equal(await reader.readLine(5), null);
  const waiting = reader.readLine(1000);
  reader.fail(new Error('Bluetooth接続が切断されました。'));
  await assert.rejects(waiting, /切断/);
});

test('splits BLE writes into 180-byte chunks and falls back to writes with response', async () => {
  const packet = Uint8Array.from({ length: 8200 }, (_, index) => index & 255);
  const calls = [];
  const characteristic = {
    properties: { writeWithoutResponse: true },
    async writeValueWithoutResponse(chunk) {
      calls.push(['fast', chunk.length]);
      if (calls.length === 3) throw new Error('not supported');
    },
    async writeValueWithResponse(chunk) {
      calls.push(['response', chunk.length]);
    },
  };
  await createChunkWriter(characteristic)(packet);
  assert.ok(calls.every(([, size]) => size <= bluetoothChunk));
  assert.deepEqual(calls.slice(0, 4), [['fast', 180], ['fast', 180], ['fast', 180], ['response', 180]]);
  assert.ok(calls.slice(3).every(([mode]) => mode === 'response'));
  assert.equal(calls.filter(([mode], index) => index !== 2 || mode !== 'fast')
    .reduce((sum, [, size]) => sum + size, 0), packet.length);

  const received = [];
  const small = {
    properties: { writeWithoutResponse: false },
    async writeValueWithoutResponse() { assert.fail('write without response is not offered'); },
    async writeValueWithResponse(chunk) {
      if (chunk.length > 20) throw new Error('MTU too small');
      received.push(...chunk);
    },
  };
  await createChunkWriter(small)(packet.slice(0, 400));
  assert.deepEqual(received, [...packet.slice(0, 400)]);
});

test('runs the preset and legacy protocols over a chunked BLE link with split notifications', async () => {
  const board = fakeBoard();
  const reader = createLineReader();
  let sent = 0;
  const characteristic = {
    async writeValueWithoutResponse(chunk) {
      assert.ok(chunk.length <= bluetoothChunk);
      board.receive(Uint8Array.from(chunk));
      // Deliver each reply in small notifications, like a board with a small MTU.
      while (board.replies.length) {
        const bytes = encoder.encode(`${board.replies.shift()}\n`);
        for (let offset = 0; offset < bytes.length; offset += 7) reader.push(bytes.slice(offset, offset + 7));
      }
      sent++;
    },
  };
  const write = createChunkWriter(characteristic);
  const link = { kind: 'bluetooth', replyTimeout: 20000, write: packet => write(packet), readLine: t => reader.readLine(t) };
  const animation = [frame(grid(64, 64), 10), frame(grid(64, 64), 20)];
  await sendPreset(link, 8, 'プリセット8', animation, 64, 'GRB');
  const listed = await listPresets(link);
  assert.deepEqual(listed.slots[7], { slot: 8, animated: true, frames: 2, name: 'プリセット8' });
  assert.ok(sent > 2 * Math.ceil(8192 / bluetoothChunk));

  // LED64/1 and LED64/2 run unchanged over the same link.
  const legacy = fakeBoard({
    answer: line => ({
      'LED64/1 PING': 'LED64/1 READY 64 64 EMPTY',
    })[line] ?? (line.startsWith('LED64/1 FRAME ') ? `LED64/1 OK ${line.split(' ')[2]}` : undefined),
  });
  let legacyBytes = new Uint8Array();
  const legacyLink = {
    kind: 'bluetooth',
    async write(packet) {
      const header = packet.indexOf(10);
      legacyBytes = packet.slice(header + 1);
      legacy.receive(packet.slice(0, header + 1));
    },
    readLine: legacy.link.readLine,
  };
  await sendFrames(legacyLink, [frame(grid(64, 64))], 64, 'RGB');
  assert.equal(legacyBytes.length, 12288);
});

test('stores a 24-bit preset animation when the board accepts it', async () => {
  const shade = grid(64, 64);
  shade.pixels.fill(0x102030);
  const board = fakeBoard({ trueColor: true });
  await sendPreset(board.link, 2, '', [frame(shade, 100), frame(grid(64, 64), 100)], 255, 'RGB');
  assert.ok(board.commands.includes('LED64/4 BEGIN 2 2 255 0 - 24'));
  assert.deepEqual(board.payloads[0], packPixels(shade, true, 'RGB', true));
  assert.deepEqual([...board.payloads[0].slice(0, 3)], [0x10, 0x20, 0x30]);
  const compact = fakeBoard({ trueColor: true, runLength: true });
  await sendPreset(compact.link, 3, '', [frame(shade, 100), frame(grid(64, 64), 100)], 255, 'RGB');
  assert.deepEqual(compact.payloads.map(bytes => bytes.length), [68, 68]);
  assert.deepEqual([...compact.payloads[0].slice(0, 4)], [255, 0x10, 0x20, 0x30]);
  assert.ok(compact.commands.some(line => line.startsWith('LED64/4 FRAME 100 ') && line.endsWith(' 68')));
  const legacy = fakeBoard();
  await assert.rejects(
    sendPreset(legacy.link, 2, '', [frame(shade, 100), frame(shade, 100)], 255, 'RGB'), /受信用プログラムを更新/,
  );
});

test('reads presets back into editor colors for each stored format and color order', async () => {
  const picture = grid(64, 64);
  picture.pixels = picture.pixels.map((_, index) => (index * 2654435761) % 0x1000000);
  const banner = grid(64, 64);
  banner.pixels.fill(0x00c0ff, 64 * 20, 64 * 44);
  const original = [frame(picture, 120), frame(banner, 1), frame(grid(64, 64), 60000)];
  for (const order of ['RGB', 'GRB', 'BGR']) {
    const board = fakeBoard({ trueColor: true, runLength: true });
    await sendPreset(board.link, 4, '', original, 200, order);
    const progress = [];
    const bytes = await readPreset(board.link, 4, { progress: (done, total) => progress.push([done, total]) });
    assert.equal(progress.at(-1)[0], bytes.length);
    assert.ok(progress.length > 1);
    const { brightness, frames } = decodePresetFile(bytes, order);
    assert.equal(brightness, 200);
    assert.deepEqual(frames.map(item => item.milliseconds), [120, 1, 60000]);
    assert.deepEqual(frames.map(item => item.grid), original.map(item => item.grid));
  }
  const still = fakeBoard();
  await sendPreset(still.link, 1, '', [frame(picture)], 64, 'GBR');
  const decoded = decodePresetFile(await readPreset(still.link, 1), 'GBR');
  assert.equal(decoded.brightness, 64);
  assert.deepEqual(decoded.frames[0].grid, picture);
});

test('reads RGB565 presets from older uploads to the nearest 8-bit colors', async () => {
  const shade = grid(64, 64);
  shade.pixels.fill(0xf8fcf8);
  shade.pixels[1] = 0x081018;
  const board = fakeBoard();
  await sendPreset(board.link, 2, '', [frame(shade, 100), frame(grid(64, 64), 100)], 128, 'RGB');
  const { frames } = decodePresetFile(await readPreset(board.link, 2), 'RGB');
  assert.equal(frames[0].grid.pixels[0], 0xffffff);
  assert.equal(frames[0].grid.pixels[1], 0x081018);
});

test('reports receivers that cannot read presets and damaged data', async () => {
  const old = fakeBoard({ readable: false });
  await sendPreset(old.link, 1, '', [frame(grid(64, 64))], 64, 'RGB');
  await assert.rejects(readPreset(old.link, 1), error => error.message === presetReadUnsupported);
  const empty = fakeBoard();
  await assert.rejects(readPreset(empty.link, 3), /そのプリセットは空です/);
  const damaged = fakeBoard({
    answer: line => (line.startsWith('LED64/4 READ') ? 'LED64/4 PART 1 0 0 00000000 12294' : undefined),
  });
  await sendPreset(damaged.link, 1, '', [frame(grid(64, 64))], 64, 'RGB');
  await assert.rejects(readPreset(damaged.link, 1), /ずれがありました/);
  assert.throws(() => decodePresetFile(new Uint8Array(100)), /形式を読み取れませんでした/);
});
