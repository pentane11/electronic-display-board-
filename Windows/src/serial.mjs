const encoder = new TextEncoder();
const channelShifts = Object.freeze({
  RGB: [16, 8, 0],
  RBG: [16, 0, 8],
  GRB: [8, 16, 0],
  GBR: [8, 0, 16],
  BRG: [0, 16, 8],
  BGR: [0, 8, 16],
});

export function checksum(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).toUpperCase().padStart(8, '0');
}

// Brightness is the board's 0-255 level. Receivers before 24-bit animations accept up to 128 (50 %).
export const minBrightness = 8;
export const maxBrightness = 255;
export const legacyMaxBrightness = 128;
export const brightnessNeedsUpdate =
  '明るさを50%より上げるには、ESP32-LEDPROの受信用プログラムを更新してください。';

// Animated frames are RGB565 unless the receiver accepts 24-bit (RGB888) animations.
export function packPixels(grid, animated, order = 'RGB', trueColor = false) {
  if (!Object.hasOwn(channelShifts, order)) throw new Error('パネルの色順を選択してください。');
  // The order names the physical colors produced by the board's R, G and B signals.
  const [first, second, third] = channelShifts[order];
  const rgb565 = animated && !trueColor;
  const stride = rgb565 ? 2 : 3;
  const bytes = new Uint8Array(grid.pixels.length * stride);
  for (const [index, rgb] of grid.pixels.entries()) {
    const red = (rgb >> first) & 255;
    const green = (rgb >> second) & 255;
    const blue = (rgb >> third) & 255;
    const offset = index * stride;
    if (rgb565) {
      const value = ((red >> 3) << 11) | ((green >> 2) << 5) | (blue >> 3);
      bytes[offset] = value;
      bytes[offset + 1] = value >> 8;
    } else {
      bytes[offset] = red;
      bytes[offset + 1] = green;
      bytes[offset + 2] = blue;
    }
  }
  return bytes;
}

function checkBrightness(brightness) {
  if (!Number.isInteger(brightness) || brightness < minBrightness || brightness > maxBrightness) {
    throw new Error('明るさを設定範囲内にしてください。');
  }
}

// Compresses an RGB888 frame into runs of a count (1-255) and one color. Returns the raw
// frame when the runs would not be shorter, so the receiver can tell the two apart by size.
export function compressFrame(bytes) {
  const runs = new Uint8Array(bytes.length);
  let size = 0;
  for (let offset = 0; offset < bytes.length;) {
    const [red, green, blue] = [bytes[offset], bytes[offset + 1], bytes[offset + 2]];
    let count = 1;
    while (count < 255 && offset + count * 3 < bytes.length && bytes[offset + count * 3] === red &&
        bytes[offset + count * 3 + 1] === green && bytes[offset + count * 3 + 2] === blue) {
      count++;
    }
    if (size + 4 >= bytes.length) return bytes;
    runs.set([count, red, green, blue], size);
    size += 4;
    offset += count * 3;
  }
  return runs.slice(0, size);
}

// Asks whether the receiver stores 24-bit animations, brightness up to 255 and run-length frames.
async function colorSupport(exchange, version) {
  return exchange.ask('COLOR', line => {
    if (line.startsWith(`${version} COLOR 24`)) return { trueColor: true, runLength: line.split(' ').includes('RLE') };
    if (line === `${version} ERROR COMMAND`) return { trueColor: false, runLength: false };
    return undefined;
  });
}

// Packs one animation frame and names its FRAME command.
function animationFrame(item, order, { trueColor, runLength }) {
  const raw = packPixels(item.grid, true, order, trueColor);
  const bytes = runLength ? compressFrame(raw) : raw;
  const size = runLength ? ` ${bytes.length}` : '';
  return { bytes, command: `FRAME ${item.milliseconds} ${checksum(bytes)}${size}` };
}

function checkLegacyBrightness(trueColor, brightness) {
  if (!trueColor && brightness > legacyMaxBrightness) throw new Error(brightnessNeedsUpdate);
}

// An older receiver rejects brightness above 128 as an unknown command.
async function withBrightness(brightness, version, send) {
  try {
    return await send();
  } catch (error) {
    if (brightness > legacyMaxBrightness && error.cause === `${version} ERROR COMMAND`) {
      throw new Error(brightnessNeedsUpdate, { cause: error.cause });
    }
    throw error;
  }
}

function checkError(line, version) {
  if (!line?.startsWith(`${version} ERROR `)) return;
  const errors = {
    PANEL: '制御基板がLEDパネルを初期化できませんでした。',
    STORAGE: '制御基板で表示を保存できませんでした。',
    CHECKSUM: '受信内容にずれがありました。もう一度書き込んでください。',
    TIMEOUT: '制御基板への送信が時間内に完了しませんでした。',
    SLOT: 'プリセットの番号が正しくありません。',
    EMPTY: 'そのプリセットは空です。',
    BUSY: '別の接続で転送中です。',
    FRAME: '基板が圧縮したフレームを読み取れませんでした。もう一度書き込んでください。',
    LIVE: '画面ミラーリング中のため操作できません。ミラーリングを止めてください。',
  };
  throw new Error(errors[line.split(' ').at(-1)] ?? `制御基板の応答: ${line}`, { cause: line });
}

async function connect(link, version, signal, inspect) {
  const deadline = performance.now() + (link.connectTimeout ?? 5000);
  let ready;
  while (!ready && performance.now() < deadline) {
    signal?.throwIfAborted();
    await link.write(encoder.encode(`${version} PING
`));
    const replyDeadline = Math.min(deadline, performance.now() + (link.pingInterval ?? 450));
    while (!ready && performance.now() < replyDeadline) {
      const line = await link.readLine(replyDeadline - performance.now());
      signal?.throwIfAborted();
      if (line === null) break;
      if (line.startsWith(`${version} READY 64 64 `)) ready = line;
      if (line.endsWith('ERROR PANEL') || line.endsWith('ERROR STORAGE') || line.endsWith('ERROR BUSY')) {
        checkError(line, version);
      }
      inspect?.(line);
    }
  }
  signal?.throwIfAborted();
  if (!ready) {
    const where = link.kind === 'bluetooth' ? 'Bluetooth接続' : 'USBポート';
    const errors = {
      'LED64/1': `掲示板から応答がありません。${where}とファームウェアを確認してください。`,
      'LED64/2': `動画・点滅用の受信用プログラムから応答がありません。${where}とファームウェアを確認してください。`,
      'LED64/3': `画面ミラーリングに対応したファームウェアから応答がありません。${where}とファームウェアを確認してください。`,
      'LED64/4': `プリセットに対応したファームウェアから応答がありません。${where}とファームウェアを確認してください。`,
    };
    throw new Error(errors[version]);
  }

  const failure = {
    'LED64/3': '掲示板から映像転送の応答が届きませんでした。',
    'LED64/4': '掲示板から応答が届きませんでした。',
  }[version] ?? '基板から保存完了の応答が届きませんでした。';
  // Waits for the next reply line that `match` accepts; board errors are thrown.
  const receive = async match => {
    const end = performance.now() + (link.replyTimeout ?? 5000);
    while (performance.now() < end) {
      const line = await link.readLine(end - performance.now());
      if (line === null) break;
      const result = match(line);
      if (result !== undefined) return result;
      checkError(line, version);
    }
    throw new Error(failure);
  };
  // Sends one command and resolves with the first reply line that `match` accepts.
  const ask = async (command, match, payload = new Uint8Array()) => {
    const header = encoder.encode(`${version} ${command}
`);
    const packet = new Uint8Array(header.length + payload.length);
    packet.set(header);
    packet.set(payload, header.length);
    await link.write(packet);
    return receive(match);
  };
  const exchange = (command, expected, payload) =>
    ask(command, line => (line === `${version} ${expected}` ? true : undefined), payload);
  exchange.ask = ask;
  exchange.receive = receive;
  exchange.ready = ready;
  return exchange;
}

export async function sendFrames(
  link, frames, brightness, order, progress = () => {}, { signal, willCommit = () => {} } = {},
) {
  const animated = frames.length > 1;
  const version = animated ? 'LED64/2' : 'LED64/1';
  if (!Object.hasOwn(channelShifts, order)) throw new Error('パネルの色順を選択してください。');
  checkBrightness(brightness);
  const exchange = await connect(link, version, signal);
  const beginSaving = () => {
    signal?.throwIfAborted();
    willCommit();
  };
  signal?.throwIfAborted();
  if (!animated) {
    const bytes = packPixels(frames[0].grid, false, order);
    const crc = checksum(bytes);
    // The legacy receiver saves the still as soon as the full payload arrives.
    beginSaving();
    await withBrightness(brightness, version, () => exchange(`FRAME ${crc} ${brightness} 0`, `OK ${crc}`, bytes));
    return;
  }
  if (frames.some(item => item.milliseconds < 50)) {
    try {
      await exchange('TIMING', 'TIMING 1 60000');
    } catch (error) {
      if (error.cause === 'LED64/2 ERROR COMMAND') {
        throw new Error('50 ms未満のフレームを送るには、ESP32-LEDPROの受信用プログラムを更新してください。');
      }
      throw error;
    }
  }
  signal?.throwIfAborted();
  const support = await colorSupport(exchange, version);
  checkLegacyBrightness(support.trueColor, brightness);
  signal?.throwIfAborted();
  await exchange(`BEGIN ${frames.length} ${brightness} 0${support.trueColor ? ' 24' : ''}`, 'OPEN');
  for (const [index, item] of frames.entries()) {
    signal?.throwIfAborted();
    const { bytes, command } = animationFrame(item, order, support);
    await exchange(command, `STORED ${index + 1}`, bytes);
    progress(index + 1, frames.length);
  }
  beginSaving();
  await exchange('COMMIT', `OK ${frames.length}`);
}

export const presetSlots = 8;
export const presetNameBytes = 48;
export const presetsUnsupported =
  'この掲示板のファームウェアはプリセットに対応していません。受信用プログラムを更新してください。';
const hexBytes = /^(?:[0-9a-f]{2})*$/i;

// Shortens a name to the board limit without splitting a character.
export function fitName(name, limit = presetNameBytes) {
  let size = 0;
  let fitted = '';
  for (const character of String(name)) {
    size += encoder.encode(character).length;
    if (size > limit) return { name: fitted, truncated: true };
    fitted += character;
  }
  return { name: fitted, truncated: false };
}

export function encodeName(name) {
  const bytes = encoder.encode(name);
  if (bytes.length > presetNameBytes) throw new Error(`名前は${presetNameBytes}バイト以内にしてください。`);
  if (!bytes.length) return '-';
  return Array.from(bytes, byte => byte.toString(16).toUpperCase().padStart(2, '0')).join('');
}

export function decodeName(hex) {
  if (hex === '-' || hex === undefined) return '';
  if (!hexBytes.test(hex)) throw new Error('基板から届いた名前を読み取れませんでした。');
  const bytes = Uint8Array.from(hex.match(/../g) ?? [], pair => parseInt(pair, 16));
  return new TextDecoder().decode(bytes);
}

function validSlot(slot, allowNormal = false) {
  if (!Number.isInteger(slot) || slot < (allowNormal ? 0 : 1) || slot > presetSlots) {
    throw new Error('プリセットの番号が正しくありません。');
  }
}

function parseReady(line) {
  const [, , , , slots, active] = line.split(' ');
  return {
    maxSlots: Number(slots) || presetSlots,
    active: Number(active) || 0,
  };
}

// Opens a LED64/4 session.
async function openPresets(link, { signal } = {}) {
  const exchange = await connect(link, 'LED64/4', signal, line => {
    // Firmware without presets answers unknown LED64/4 lines through the still receiver.
    if (line === 'LED64/4 ERROR COMMAND' || line === 'LED64/1 ERROR COMMAND') {
      throw new Error(presetsUnsupported, { cause: line });
    }
    if (line.endsWith(' ERROR LIVE') || line.endsWith(' ERROR BUSY')) checkError(line, line.split(' ')[0]);
  });
  signal?.throwIfAborted();
  return exchange;
}

export async function listPresets(link, { signal } = {}) {
  const exchange = await openPresets(link, { signal });
  const { maxSlots, active } = parseReady(exchange.ready);
  const slots = Array(Math.min(maxSlots, presetSlots)).fill(null);
  let filled = 0;
  signal?.throwIfAborted();
  let line = await exchange.ask('LIST', accept);
  for (;; line = await exchange.receive(accept)) {
    if (line.end) {
      if (line.count !== filled) throw new Error('基板のプリセット一覧を最後まで受け取れませんでした。');
      return { maxSlots, active, slots };
    }
    slots[line.slot - 1] = line.preset;
    filled++;
  }

  function accept(line) {
    const parts = line.split(' ');
    if (parts[0] !== 'LED64/4') return undefined;
    if (parts[1] === 'END' && parts.length === 3) return { end: true, count: Number(parts[2]) };
    if (parts[1] !== 'SLOT' || parts.length !== 6) return undefined;
    const slot = Number(parts[2]);
    const frames = Number(parts[4]);
    if (!Number.isInteger(slot) || slot < 1 || slot > slots.length || !['STILL', 'ANIM'].includes(parts[3]) ||
        !Number.isInteger(frames) || frames < 1) {
      throw new Error(`基板のプリセット一覧を読み取れませんでした: ${line}`);
    }
    return { slot, preset: { slot, animated: parts[3] === 'ANIM', frames, name: decodeName(parts[5]) } };
  }
}

export async function showPreset(link, slot, { signal } = {}) {
  validSlot(slot, true);
  const exchange = await openPresets(link, { signal });
  signal?.throwIfAborted();
  await exchange(`SHOW ${slot}`, `SHOWING ${slot}`);
  return slot;
}

export async function deletePreset(link, slot, { signal } = {}) {
  validSlot(slot);
  const exchange = await openPresets(link, { signal });
  signal?.throwIfAborted();
  await exchange(`DELETE ${slot}`, `DELETED ${slot}`);
}

export async function renamePreset(link, slot, name, { signal } = {}) {
  validSlot(slot);
  const hex = encodeName(name);
  const exchange = await openPresets(link, { signal });
  signal?.throwIfAborted();
  await exchange(`NAME ${slot} ${hex}`, `NAMED ${slot}`);
}

export async function sendPreset(
  link, slot, name, frames, brightness, order, progress = () => {}, { signal, willCommit = () => {} } = {},
) {
  validSlot(slot);
  const hex = encodeName(name);
  if (!Object.hasOwn(channelShifts, order)) throw new Error('パネルの色順を選択してください。');
  if (!frames.length || frames.length > 96) throw new Error('プリセットには1〜96フレームを登録できます。');
  if (frames.some(item => !Number.isInteger(item.milliseconds) || item.milliseconds < 1 ||
      item.milliseconds > 60000)) {
    throw new Error('フレームの表示時間は1〜60000 msにしてください。');
  }
  checkBrightness(brightness);
  const exchange = await openPresets(link, { signal });
  const beginSaving = () => {
    signal?.throwIfAborted();
    willCommit();
  };
  signal?.throwIfAborted();
  if (frames.length === 1) {
    const bytes = packPixels(frames[0].grid, false, order);
    const crc = checksum(bytes);
    beginSaving();
    await withBrightness(brightness, 'LED64/4',
      () => exchange(`STILL ${slot} ${crc} ${brightness} 0 ${hex}`, `OK ${slot} ${crc}`, bytes));
    progress(1, 1);
    return;
  }
  const support = await colorSupport(exchange, 'LED64/4');
  checkLegacyBrightness(support.trueColor, brightness);
  signal?.throwIfAborted();
  await exchange(`BEGIN ${slot} ${frames.length} ${brightness} 0 ${hex}${support.trueColor ? ' 24' : ''}`, 'OPEN');
  for (const [index, item] of frames.entries()) {
    signal?.throwIfAborted();
    const { bytes, command } = animationFrame(item, order, support);
    await exchange(command, `STORED ${index + 1}`, bytes);
    progress(index + 1, frames.length);
  }
  beginSaving();
  await exchange('COMMIT', `OK ${slot} ${frames.length}`);
}

export const presetReadUnsupported =
  'この掲示板の受信用プログラムはプリセットの読み出しに対応していません。受信用プログラムを更新してください。';
// The largest preset is a 96-frame RGB888 animation: 8 + 96 * (2 + 2 + 12288) bytes.
const maxPresetFileBytes = 8 + 96 * (4 + 12288);

function decodeBase64(text) {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) {
    throw new Error('基板から届いたプリセットのデータを読み取れませんでした。');
  }
  return Uint8Array.from(atob(text), character => character.charCodeAt(0));
}

// Reads the stored file of a preset with READ. The board answers each READ with up to
// 1536 bytes as base64 DATA lines and a PART line that checks them.
export async function readPreset(link, slot, { signal, progress = () => {} } = {}) {
  validSlot(slot);
  const exchange = await openPresets(link, { signal });
  let file;
  let offset = 0;
  do {
    signal?.throwIfAborted();
    const chunks = [];
    let line;
    try {
      line = await exchange.ask(`READ ${slot} ${offset}`, accept);
    } catch (error) {
      if (error.cause === 'LED64/4 ERROR COMMAND') throw new Error(presetReadUnsupported, { cause: error.cause });
      throw error;
    }
    for (; line.data; line = await exchange.receive(accept)) chunks.push(line.data);
    const block = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
    let position = 0;
    for (const chunk of chunks) {
      block.set(chunk, position);
      position += chunk.length;
    }
    file ??= new Uint8Array(line.size);
    if (line.slot !== slot || line.offset !== offset || line.length !== block.length || line.size !== file.length ||
        (offset + block.length < file.length && block.length === 0) || checksum(block) !== line.crc) {
      throw new Error('基板から届いたプリセットのデータにずれがありました。もう一度読み込んでください。');
    }
    file.set(block, offset);
    offset += block.length;
    progress(offset, file.length);
  } while (offset < file.length);
  return file;

  function accept(line) {
    if (line.startsWith('LED64/4 DATA ')) return { data: decodeBase64(line.slice(13)) };
    const parts = line.split(' ');
    if (parts[0] !== 'LED64/4' || parts[1] !== 'PART' || parts.length !== 7) return undefined;
    const [slotText, offsetText, lengthText, crc, sizeText] = parts.slice(2);
    const values = [slotText, offsetText, lengthText, sizeText].map(Number);
    if (!values.every(Number.isInteger) || values[3] < 1 || values[3] > maxPresetFileBytes) {
      throw new Error(`基板から届いたプリセットのデータを読み取れませんでした: ${line}`);
    }
    const [lineSlot, lineOffset, length, size] = values;
    return { slot: lineSlot, offset: lineOffset, length, crc: crc.toUpperCase(), size };
  }
}

// Turns stored panel bytes back into editor colors: the inverse of packPixels.
function unpackPixel(bytes, offset, rgb565, order, swap) {
  let signals;
  if (rgb565) {
    const value = bytes[offset] | bytes[offset + 1] << 8;
    const red = value >> 11;
    const green = value >> 5 & 63;
    const blue = value & 31;
    signals = [red << 3 | red >> 2, green << 2 | green >> 4, blue << 3 | blue >> 2];
  } else {
    signals = [bytes[offset], bytes[offset + 1], bytes[offset + 2]];
  }
  // The board shows a stored swap flag by exchanging the green and blue signals.
  if (swap) signals = [signals[0], signals[2], signals[1]];
  const [first, second, third] = channelShifts[order];
  return (signals[0] << first | signals[1] << second | signals[2] << third) >>> 0;
}

function unpackGrid(bytes, rgb565, order, swap) {
  const stride = rgb565 ? 2 : 3;
  const pixels = Array.from({ length: 64 * 64 }, (_, index) =>
    unpackPixel(bytes, index * stride, rgb565, order, swap));
  return { width: 64, height: 64, pixels };
}

function expandRuns(runs) {
  const bytes = new Uint8Array(64 * 64 * 3);
  let position = 0;
  for (let offset = 0; offset < runs.length; offset += 4) {
    const count = runs[offset];
    if (count === 0 || position + count * 3 > bytes.length) return undefined;
    for (let index = 0; index < count; index++, position += 3) bytes.set(runs.subarray(offset + 1, offset + 4), position);
  }
  return position === bytes.length ? bytes : undefined;
}

// Decodes a preset file read from the board into editor frames, with the stored brightness.
// `order` is the panel color order the preset was written with.
export function decodePresetFile(bytes, order = 'RGB') {
  if (!Object.hasOwn(channelShifts, order)) throw new Error('パネルの色順を選択してください。');
  const broken = () => new Error('基板のプリセットの形式を読み取れませんでした。');
  const word = offset => bytes[offset] | bytes[offset + 1] << 8;
  const stillBytes = 2 + 4 + 64 * 64 * 3;
  if (bytes.length === stillBytes) {
    const [brightness, swap] = bytes;
    const pixels = bytes.subarray(6);
    const crc = ((bytes[2] | bytes[3] << 8 | bytes[4] << 16 | bytes[5] << 24) >>> 0)
      .toString(16).toUpperCase().padStart(8, '0');
    if (crc !== checksum(pixels) || swap > 1) throw broken();
    return { brightness, frames: [{ grid: unpackGrid(pixels, false, order, swap), milliseconds: 500 }] };
  }
  const magic = [76, 69, 68, 50]; // "LED2"
  if (bytes.length < 8 || magic.some((value, index) => bytes[index] !== value)) throw broken();
  const [count, brightness, swap, format] = bytes.subarray(4, 8);
  if (count < 2 || count > 96 || swap > 1 || format > 2) throw broken();
  const frames = [];
  let position = 8;
  for (let index = 0; index < count; index++) {
    if (position + 2 > bytes.length) throw broken();
    const milliseconds = word(position);
    position += 2;
    let size = format === 0 ? 64 * 64 * 2 : 64 * 64 * 3;
    if (format === 2) {
      if (position + 2 > bytes.length) throw broken();
      size = word(position);
      position += 2;
    }
    if (milliseconds < 1 || milliseconds > 60000 || position + size > bytes.length) throw broken();
    let payload = bytes.subarray(position, position + size);
    position += size;
    if (format === 2 && size !== 64 * 64 * 3) payload = expandRuns(payload);
    if (!payload) throw broken();
    frames.push({ grid: unpackGrid(payload, format === 0, order, swap), milliseconds });
  }
  if (position !== bytes.length) throw broken();
  return { brightness, frames };
}

export function packMirrorPixels(grid, order = 'RGB') {
  const [r, g, b] = channelShifts[order];
  const pixels = Uint8Array.from(grid.pixels, value =>
    (value >> r & 0xe0) | (value >> g >> 3 & 0x1c) | (value >> b >> 6 & 3));
  const encoded = [];
  for (let index = 0; index < pixels.length;) {
    const value = pixels[index];
    let count = 1;
    while (count < 255 && index + count < pixels.length && pixels[index + count] === value) count++;
    encoded.push(count, value);
    index += count;
  }
  return encoded.length < pixels.length ? Uint8Array.from(encoded) : pixels;
}

// The screen capture runs at 8-10 frames per second, so a frame starts at most every 100 ms.
export const mirrorFrameMilliseconds = 100;

// Milliseconds to wait before the next mirrored frame when the last one started at `startedAt`.
export function mirrorDelay(startedAt, now) {
  return Math.max(0, mirrorFrameMilliseconds - (now - startedAt));
}

// Streams the shared screen until `signal` aborts. `onShown` gets the time of each shown frame.
export async function sendMirror(link, brightness, order, readFrame, signal, onReady, onShown = () => {}) {
  if (!Object.hasOwn(channelShifts, order)) throw new Error('パネルの色順を選択してください。');
  checkBrightness(brightness);
  const exchange = await connect(link, 'LED64/3');
  signal.throwIfAborted();
  try {
    await withBrightness(brightness, 'LED64/3', () => exchange(`START ${brightness} 0`, 'OPEN'));
    while (!signal.aborted) {
      const startedAt = performance.now();
      const grid = readFrame();
      if (!grid) throw new Error('共有画面の映像を取得できませんでした。');
      const pixels = packMirrorPixels(grid, order);
      const crc = checksum(pixels);
      await exchange(`FRAME ${pixels.length} ${crc}`, `SHOWN ${crc}`, pixels);
      onShown(performance.now());
      if (onReady) {
        onReady();
        onReady = undefined;
      }
      const delay = mirrorDelay(startedAt, performance.now());
      if (!signal.aborted && delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
    }
  } finally {
    await exchange('STOP', 'STOPPED').catch(() => {});
  }
}

export function writePanel(port, frames, brightness, order, progress, options) {
  options?.signal?.throwIfAborted();
  return withPort(port, link => sendFrames(link, frames, brightness, order, progress, options));
}

export function mirrorPanel(port, brightness, order, readFrame, signal, onReady) {
  return withPort(port, link => sendMirror(link, brightness, order, readFrame, signal, onReady));
}

export async function withPort(port, transfer) {
  await port.open({ baudRate: 115200, bufferSize: 16384 });
  const reader = port.readable.getReader();
  const writer = port.writable.getWriter();
  const decoder = new TextDecoder();
  let pending = '';
  let failure;
  let wake;
  const receive = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        pending += decoder.decode(value, { stream: true });
        if (pending.length > 8192) pending = pending.slice(-8192);
        wake?.();
      }
    } catch (error) {
      failure = error;
    } finally {
      failure ??= new Error('USB接続が切断されました。');
      wake?.();
    }
  })();

  const link = {
    kind: 'usb',
    async write(packet) {
      let timer;
      try {
        await Promise.race([
          writer.write(packet),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('USBへの送信が時間内に完了しませんでした。')), 6000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
    async readLine(timeout) {
      const deadline = performance.now() + timeout;
      while (true) {
        const newline = pending.indexOf('\n');
        if (newline >= 0) {
          const line = pending.slice(0, newline).replace(/\r$/, '');
          pending = pending.slice(newline + 1);
          return line;
        }
        if (failure) throw failure;
        const remaining = deadline - performance.now();
        if (remaining <= 0) return null;
        await new Promise(resolve => {
          const timer = setTimeout(resolve, remaining);
          wake = () => { clearTimeout(timer); resolve(); };
        });
        wake = undefined;
      }
    },
  };

  try {
    await transfer(link);
  } finally {
    await reader.cancel().catch(() => {});
    await receive;
    reader.releaseLock();
    writer.releaseLock();
    await port.close().catch(() => {});
  }
}
