import {
  amber, applyPixelEdits, decodeProject, drawLine, encodeProject, frame, frameIndexAt, grid,
  maxDuration, maxFrames, minDuration, resizeGrid, rgbTestFrame, squareSelection, stampGrid, validInteger, validSize,
} from './model.mjs';
import {
  loadDotFonts, loadImage, loadMedia, paintGrid, readMirroredFrame, renderFace, scrollingText, textGrid,
} from './media.mjs';
import { readPresets, savePreset } from './presets.mjs';
import { disconnectBoard, isConnected, requestBoard, withBluetooth } from './bluetooth.mjs';
import {
  decodePresetFile, deletePreset, fitName, listPresets, presetNameBytes, presetSlots, readPreset, renamePreset,
  sendFrames, sendMirror, sendPreset, showPreset, withPort,
} from './serial.mjs';

const $ = id => document.getElementById(id);
const history = [];
const future = [];
const matrix = $('matrix');
const panel = $('panel');
const brushSize = $('brush-size');
const brushOutline = $('brush-outline');
const faceZoom = $('face-zoom');
const applyFace = $('apply-face-zoom');
const applyAllFaces = $('apply-all-face-zoom');
const presetButtons = [...document.querySelectorAll('[data-preset]')];
const presets = new Map();
let presetsLoaded = false;
let color = amber;
let tool = 'pen';
let stamp;
let drag;
let playing = false;
let playbackID = 0;
let panelWrite;
let usbRequest;
let bluetoothRequest;
let bluetoothSearch;
let bluetoothDevice;
let knownChoice;
let dialogKind = 'usb';
let connectPurpose;
let transport = 'usb';
let sendingColorTest = false;
let mirrorControl;
let captureRequest;
let lastPanelPort;
let movieImport;
let faceBusy = false;
let previousFaceZoom;
await loadDotFonts();

// Fonts tried in order. In the automatic choice, one line uses DotGothic16 and several lines
// or scrolling text use PixelMplus12; text that does not fit falls back to the next font.
function textFonts(kind, text) {
  const chosen = $('text-font')?.value ?? 'auto';
  if (chosen !== 'auto') return [chosen];
  const multiline = /[\r\n\u2028\u2029]/.test(text.trim());
  return kind === 'scroll' || multiline ? ['dot12', 'outline'] : ['dot16', 'dot12', 'outline'];
}

function fittedText(kind, text, width, height, size, rgb, wrap = false) {
  for (const font of textFonts(kind, text)) {
    const words = textGrid(text, width, height, size, rgb, wrap, font);
    if (words) return words;
  }
  return null;
}

let state = { frames: [frame(experiment(64, 64))], selected: 0 };

const current = () => state.frames[state.selected];

function experiment(width, height) {
  return centeredMessage('実験中', width, height, amber);
}

function centeredMessage(message, width, height, color) {
  const target = grid(width, height);
  const text = fittedText('place', message, Math.max(1, width - 8), Math.max(1, height - 2), 32, color);
  return text ? centerStamp(target, text) : target;
}

function centerStamp(target, stamp) {
  return stampGrid(target, stamp, Math.floor((target.width - stamp.width) / 2),
    Math.floor((target.height - stamp.height) / 2));
}

function report(message, error = false) {
  for (const id of ['status', 'board-status']) {
    $(id).textContent = message;
    $(id).classList.toggle('error', error);
  }
}

function remember(previous) {
  history.push(previous);
  if (history.length > 30) history.shift();
  future.length = 0;
}

function setState(frames, selected = state.selected) {
  stopPreview();
  stamp = undefined;
  remember(state);
  state = { frames, selected };
  render();
}

function replaceFrame(item, previous = state) {
  const frames = previous.frames.slice();
  frames[previous.selected] = item;
  return { frames, selected: previous.selected };
}

function applyFrame(item) {
  setState(replaceFrame(item).frames);
}

function travel(from, to) {
  if (!from.length) return;
  stopPreview();
  stamp = undefined;
  to.push(state);
  state = from.pop();
  render();
}

function render() {
  if (!playing) paintGrid(matrix, current().grid);
  const { width, height, pixels } = current().grid;
  panel.style.setProperty('--aspect', width / height);
  panel.style.setProperty('--columns', width);
  panel.style.setProperty('--rows', height);
  $('size').textContent = `${width} × ${height} ドット`;
  $('lit').textContent = `${pixels.filter(Boolean).length} ドット点灯`;
  $('pen').setAttribute('aria-pressed', tool === 'pen' && !stamp);
  $('eraser').setAttribute('aria-pressed', tool === 'eraser' && !stamp);
  for (const swatch of document.querySelectorAll('[data-color]')) {
    swatch.setAttribute('aria-pressed', color === parseInt(swatch.dataset.color, 16) && tool === 'pen');
  }
  $('color').value = `#${color.toString(16).padStart(6, '0')}`;
  if (stamp || playing) brushOutline.hidden = true;
  $('hint').textContent = playing ? 'アニメーションをループ再生中'
    : stamp ? 'グリッドをクリックして文字を配置  ·  Escでキャンセル'
      : 'クリックまたはドラッグでドットを編集';
  updateActions(width, height);
  updateFaceControls();
  renderTimeline();
}

function updateFaceControls() {
  const selectedZoom = current().face?.zoomPercent;
  if (selectedZoom !== previousFaceZoom && selectedZoom !== undefined) {
    faceZoom.value = selectedZoom;
    $('face-zoom-value').value = `${selectedZoom}%`;
  }
  previousFaceZoom = selectedZoom;
  applyFace.hidden = !state.frames.some(item => item.face);
  applyAllFaces.hidden = applyFace.hidden;
  $('align-faces').disabled = faceBusy;
  faceZoom.disabled = faceBusy;
  applyFace.disabled = faceBusy || selectedZoom === undefined;
  applyAllFaces.disabled = faceBusy;
}

function updateActions(width, height) {
  $('undo').disabled = history.length === 0;
  $('redo').disabled = future.length === 0;
  const stopping = panelWrite?.controller.signal.aborted;
  const committing = panelWrite?.committing;
  $('send').disabled = panelWrite ? stopping || committing : !!mirrorControl || width !== 64 || height !== 64;
  $('send').title = panelWrite || (width === 64 && height === 64) ? '' : '実機に書き込むには64 × 64ドットに設定します';
  $('send').textContent = stopping ? '停止中…' : committing ? '保存を確定中…'
    : panelWrite ? '書き込みを停止' : '掲示板に書き込む';
  $('mirror').disabled = !!panelWrite;
  $('mirror').textContent = mirrorControl ? 'ミラーリングを停止' : '画面ミラーリング';
  for (const button of presetButtons) button.disabled = !presetsLoaded || !!panelWrite || !!mirrorControl;
  $('register-preset').disabled = !presetsLoaded || width !== 64 || height !== 64;
  for (const id of ['transport', 'board-transport']) $(id).disabled = !!panelWrite || !!mirrorControl;
  $('board-stop').disabled = !panelWrite || stopping || committing;
  $('board-stop').textContent = stopping ? '停止中…' : '停止';
  if ($('board-dialog').open) renderBoardPresets();
  $('preview').setAttribute('aria-pressed', playing);
  panel.classList.toggle('preview', playing);
}

function renderTimeline() {
  const container = $('frames');
  const oldScroll = container.scrollLeft;
  const buttons = state.frames.map((item, index) => {
    const button = document.createElement('button');
    button.className = 'frame';
    button.setAttribute('aria-label', `フレーム ${index + 1}、${item.milliseconds}ミリ秒`);
    button.setAttribute('aria-pressed', index === state.selected);
    const thumbnail = document.createElement('canvas');
    paintGrid(thumbnail, item.grid);
    const title = document.createElement('strong');
    title.textContent = index + 1;
    const timing = document.createElement('small');
    timing.textContent = `${item.milliseconds} ms`;
    const labels = document.createElement('span');
    labels.append(title, timing);
    button.append(thumbnail, labels);
    button.onclick = () => {
      stopPreview();
      stamp = undefined;
      state = { ...state, selected: index };
      render();
      $('frames').children[index].focus({ preventScroll: true });
    };
    return button;
  });
  container.replaceChildren(...buttons);
  container.scrollLeft = oldScroll;
  buttons[state.selected].scrollIntoView({ block: 'nearest', inline: 'nearest' });
  const count = state.frames.length;
  $('count').textContent = `${state.selected + 1} / ${count}`;
  for (const id of ['duplicate', 'blank', 'blink']) $(id).disabled = count >= maxFrames;
  $('remove').disabled = count === 1;
  $('left').disabled = state.selected === 0;
  $('right').disabled = state.selected + 1 === count;
  $('duration').value = current().milliseconds;
}

function stopPreview() {
  playing = false;
  cancelAnimationFrame(playbackID);
}

function togglePreview() {
  if (playing) {
    stopPreview();
    render();
    return;
  }
  playing = true;
  stamp = undefined;
  const start = performance.now();
  let last = -1;
  function tick(now) {
    const index = frameIndexAt(state.frames, now - start);
    if (last !== index) {
      paintGrid(matrix, state.frames[index].grid);
      last = index;
    }
    playbackID = requestAnimationFrame(tick);
  }
  tick(start);
  render();
}

function chooseTool(next, rgb = color) {
  stopPreview();
  tool = next;
  color = Math.max(1, rgb);
  stamp = undefined;
  render();
}

function addFrame(blank, changeSelection = true) {
  if (state.frames.length >= maxFrames) return;
  const frames = state.frames.slice();
  const { grid: source, milliseconds } = current();
  frames.splice(state.selected + 1, 0,
    blank ? frame(grid(source.width, source.height), milliseconds) : current());
  setState(frames, state.selected + (changeSelection ? 1 : 0));
}

function moveFrame(offset) {
  const destination = state.selected + offset;
  if (destination < 0 || destination >= state.frames.length) return;
  const frames = state.frames.slice();
  [frames[state.selected], frames[destination]] = [frames[destination], frames[state.selected]];
  setState(frames, destination);
}

function point(event) {
  const bounds = matrix.getBoundingClientRect();
  return {
    x: Math.min(matrix.width - 1, Math.max(0, Math.floor((event.clientX - bounds.left) * matrix.width / bounds.width))),
    y: Math.min(matrix.height - 1, Math.max(0, Math.floor((event.clientY - bounds.top) * matrix.height / bounds.height))),
  };
}

brushSize.oninput = () => { $('brush-size-value').value = `${brushSize.value} ドット`; };

function showBrush(location, diameter = Number(brushSize.value)) {
  if (playing || stamp) return;
  const offset = Math.floor((diameter - 1) / 2);
  brushOutline.style.left = `${100 * (location.x - offset) / matrix.width}%`;
  brushOutline.style.top = `${100 * (location.y - offset) / matrix.height}%`;
  brushOutline.style.width = `${100 * diameter / matrix.width}%`;
  brushOutline.style.height = `${100 * diameter / matrix.height}%`;
  brushOutline.hidden = false;
}

matrix.addEventListener('pointerdown', event => {
  if (playing || event.button !== 0 || drag) return;
  const location = point(event);
  if (stamp) {
    applyFrame(applyPixelEdits(current(), stampGrid(current().grid, stamp, location.x, location.y)));
    return;
  }
  const previous = state;
  const copy = { ...current().grid, pixels: current().grid.pixels.slice() };
  state = replaceFrame({ ...current(), grid: copy });
  drag = { previous, pointer: event.pointerId, last: location, color: tool === 'pen' ? color : 0,
    diameter: Number(brushSize.value) };
  matrix.setPointerCapture(event.pointerId);
  drawLine(copy, location, location, drag.color, drag.diameter);
  showBrush(location, drag.diameter);
  paintGrid(matrix, copy);
});
matrix.addEventListener('pointermove', event => {
  const location = point(event);
  showBrush(location, drag?.diameter);
  if (!drag || event.pointerId !== drag.pointer) return;
  drawLine(current().grid, drag.last, location, drag.color, drag.diameter);
  drag.last = location;
  paintGrid(matrix, current().grid);
});
matrix.addEventListener('pointerleave', () => { brushOutline.hidden = true; });
function finishDrag(event) {
  if (!drag || event.pointerId !== drag.pointer) return;
  if (event.type === 'pointerup') {
    drawLine(current().grid, drag.last, point(event), drag.color, drag.diameter);
  }
  const item = drag.previous.frames[drag.previous.selected];
  if (current().grid.pixels.some((pixel, index) => pixel !== item.grid.pixels[index])) {
    remember(drag.previous);
    state = replaceFrame(applyPixelEdits(item, current().grid));
  }
  else state = drag.previous;
  drag = undefined;
  render();
}
matrix.addEventListener('pointerup', finishDrag);
matrix.addEventListener('pointercancel', finishDrag);
matrix.addEventListener('lostpointercapture', finishDrag);

function addText(center) {
  const { width, height } = current().grid;
  const value = Number($('text-size').value);
  const words = fittedText('place', $('words').value, width, height, validInteger(value, 4, 96) ? value : 20, color);
  if (!words) {
    report('このグリッドに表示できる文字列を入力してください。', true);
    return;
  }
  if (center) applyFrame(frame(centerStamp(grid(width, height), words), current().milliseconds));
  else {
    stopPreview();
    stamp = words;
    render();
  }
}

async function save(format) {
  try {
    let contents = encodeProject(state.frames);
    if (format === 'png') {
      const canvas = document.createElement('canvas');
      paintGrid(canvas, current().grid);
      const image = await new Promise(resolve => canvas.toBlob(resolve));
      contents = new Uint8Array(await image.arrayBuffer());
    }
    const name = await window.board.save(format, contents);
    if (name) report(`${name} に保存しました`);
  } catch (error) {
    report(error.message, true);
  }
}

function pickFile(id, input, handle) {
  $(id).onclick = () => $(input).click();
  $(input).onchange = async event => {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file) return;
    $(id).disabled = true;
    try { await handle(file); }
    catch (error) { report(error.message, true); }
    finally { $(id).disabled = false; }
  };
}

pickFile('open', 'project-file', async file => {
  setState(decodeProject(await file.text()), 0);
  report(`${file.name} を開きました`);
});
pickFile('image', 'image-file', async file => {
  const target = state;
  const { width, height } = current().grid;
  const image = await loadImage(file, width, height);
  if (target !== state) throw new Error('編集中のフレームが変わりました。画像をもう一度読み込んでください。');
  applyFrame(frame(image, current().milliseconds));
  report(`${file.name} を読み込みました`);
});
pickFile('movie', 'movie-file', async file => {
  const request = Symbol();
  movieImport = request;
  const { width, height } = current().grid;
  report('動画を取り込み中…');
  try {
    const frames = await loadMedia(file, width, height);
    if (movieImport !== request) return;
    setState(frames, 0);
    report(`${file.name} を ${frames.length} フレームで取り込みました`);
  } catch (error) {
    if (movieImport === request) throw error;
  } finally {
    if (movieImport === request) movieImport = undefined;
  }
});

faceZoom.oninput = () => { $('face-zoom-value').value = `${faceZoom.value}%`; };
$('align-faces').onclick = alignFaceImages;
applyFace.onclick = () => changeFaceZoom(false);
applyAllFaces.onclick = () => changeFaceZoom(true);

async function alignFaceImages() {
  const previous = state;
  const zoomPercent = Number(faceZoom.value);
  faceBusy = true;
  updateFaceControls();
  report('顔を位置合わせ中… 初回は必要なモデルや実行環境を取得します');
  try {
    const contents = await window.board.alignFaces(zoomPercent);
    if (contents === null) {
      report('顔画像の選択をキャンセルしました');
      return;
    }
    if (state !== previous) {
      report('編集中のフレームが変わったため、位置合わせの結果を開けませんでした');
      return;
    }
    movieImport = undefined;
    const frames = decodeProject(contents);
    setState(frames, 0);
    togglePreview();
    report(`顔画像を${frames.length}フレームで読み込みました（倍率${zoomPercent}%）`);
  } catch (error) {
    report(error.message, true);
  } finally {
    faceBusy = false;
    updateFaceControls();
  }
}

async function changeFaceZoom(all) {
  if (drag || faceBusy) return;
  const previous = state;
  const zoomPercent = Number(faceZoom.value);
  faceBusy = true;
  updateFaceControls();
  try {
    const frames = [];
    for (const [index, item] of previous.frames.entries()) {
      const needsZoom = item.face && item.face.zoomPercent !== zoomPercent && (all || index === previous.selected);
      frames.push(needsZoom ? await renderFace(item, zoomPercent) : item);
    }
    if (state !== previous) throw new Error('編集中のフレームが変わりました。倍率をもう一度適用してください。');
    if (frames.some((item, index) => item !== previous.frames[index])) {
      movieImport = undefined;
      setState(frames, previous.selected);
      report(`顔の倍率を ${zoomPercent}% に変更しました`);
    }
  } catch (error) {
    report(error.message, true);
  } finally {
    faceBusy = false;
    updateFaceControls();
  }
}

$('save').onclick = () => save('json');
$('export').onclick = () => save('png');
$('pen').onclick = () => chooseTool('pen');
$('eraser').onclick = () => chooseTool('eraser');
$('color').oninput = () => chooseTool('pen', parseInt($('color').value.slice(1), 16));
for (const swatch of document.querySelectorAll('[data-color]')) {
  swatch.onclick = () => chooseTool('pen', parseInt(swatch.dataset.color, 16));
}
$('center-text').onclick = () => addText(true);
$('place-text').onclick = () => addText(false);
// The last scrolling text, so moving the speed slider can rebuild it while it is still unedited.
let scrolled;
function scrollText(settings) {
  const speed = Number($('scroll-speed').value);
  let frames = null;
  for (const font of textFonts('scroll', settings.words)) {
    frames = scrollingText(
      settings.words, settings.width, settings.height, settings.size, settings.color, speed, settings.direction, font,
    );
    if (frames) break;
  }
  if (!frames) {
    report('流す文字を描画できませんでした。文字やサイズを調整してください。', true);
    return;
  }
  movieImport = undefined;
  if (scrolled && state === scrolled.state) {
    // Rebuilding at a new speed replaces the scroll without adding another undo step.
    stopPreview();
    stamp = undefined;
    state = { frames, selected: 0 };
  } else {
    setState(frames, 0);
  }
  scrolled = { state, settings };
  stopPreview();
  togglePreview();
  report(`文字スクロールを ${frames.length} フレーム、毎秒${speed}ドットで作成しました`);
}
$('scroll-text').onclick = () => {
  const { width, height } = current().grid;
  const value = Number($('text-size').value);
  const size = validInteger(value, 4, 96) ? value : 20;
  scrolled = undefined;
  scrollText({ words: $('words').value, width, height, size, color, direction: $('scroll-direction').value });
};
$('scroll-speed').oninput = () => {
  $('scroll-speed-value').value = `${$('scroll-speed').value}ドット/秒`;
};
$('scroll-speed').onchange = () => {
  if (scrolled && state === scrolled.state) scrollText(scrolled.settings);
};
$('preset').onclick = () => {
  $('words').value = '実験中';
  applyFrame(frame(experiment(current().grid.width, current().grid.height), current().milliseconds));
};
$('clear').onclick = () => applyFrame(frame(grid(current().grid.width, current().grid.height), current().milliseconds));
$('undo').onclick = () => travel(history, future);
$('redo').onclick = () => travel(future, history);
$('preview').onclick = togglePreview;
$('duplicate').onclick = () => addFrame(false);
$('blank').onclick = () => addFrame(true);
$('blink').onclick = () => addFrame(true, false);
$('left').onclick = () => moveFrame(-1);
$('right').onclick = () => moveFrame(1);
$('remove').onclick = () => {
  if (state.frames.length === 1) return;
  const frames = state.frames.filter((_, index) => index !== state.selected);
  setState(frames, Math.min(state.selected, frames.length - 1));
};
$('duration').onchange = () => {
  const milliseconds = Number($('duration').value);
  if (validInteger(milliseconds, minDuration, maxDuration) && milliseconds !== current().milliseconds) {
    applyFrame({ ...current(), milliseconds });
  } else $('duration').value = current().milliseconds;
};
$('size').onclick = () => {
  $('width').value = current().grid.width;
  $('height').value = current().grid.height;
  $('size-dialog').showModal();
};
$('cancel-size').onclick = () => $('size-dialog').close();
$('size-form').onsubmit = async event => {
  event.preventDefault();
  const width = Number($('width').value);
  const height = Number($('height').value);
  if (!validSize(width, height)) return;
  $('size-dialog').close();
  if (width === current().grid.width && height === current().grid.height) return;
  const previous = state;
  try {
    const resized = [];
    for (const item of previous.frames) {
      resized.push(item.face
        ? await renderFace(item, item.face.zoomPercent, width, height)
        : { ...item, grid: resizeGrid(item.grid, width, height) });
    }
    if (state !== previous) throw new Error('編集中のフレームが変わりました。サイズをもう一度指定してください。');
    setState(resized, previous.selected);
  } catch (error) {
    report(error.message, true);
  }
};

const presetDialog = $('preset-dialog');
$('register-preset').onclick = () => presetDialog.showModal();
$('cancel-preset').onclick = () => presetDialog.close();
$('preset-form').onsubmit = async event => {
  event.preventDefault();
  const button = $('save-preset');
  if (button.disabled) return;
  button.disabled = true;
  const slot = $('preset-slot').value;
  const { frames } = state;
  const title = $('preset-slot').selectedOptions[0].textContent;
  try {
    await savePreset(slot, encodeProject(frames));
    presets.set(slot, frames);
    presetDialog.close();
    report(`今の表示を「${title}」に登録しました`);
  } catch (error) {
    presetDialog.close();
    report(`表示を登録できませんでした。 ${error.message}`, true);
  } finally {
    button.disabled = false;
  }
};
for (const [index, button] of presetButtons.entries()) {
  button.onclick = () => {
    if (button.disabled) return;
    const frames = presets.get(button.dataset.preset) ?? [
      frame(centeredMessage(button.textContent, 64, 64, [0x5abfff, amber, 0x5bde89][index])),
    ];
    movieImport = undefined;
    setState(frames, 0);
    if (frames.length > 1) togglePreview();
    report(`「${button.textContent}」を開きました`);
    sendDisplay(true);
  };
}

const usbDialog = $('usb-dialog');
const colorOrder = $('color-order');
const savedFont = localStorage.getItem('text-font');
if ([...$('text-font').options].some(option => option.value === savedFont)) $('text-font').value = savedFont;
$('text-font').onchange = () => localStorage.setItem('text-font', $('text-font').value);
const savedOrder = localStorage.getItem('panel-color-order');
if ([...colorOrder.options].some(option => option.value === savedOrder)) colorOrder.value = savedOrder;
colorOrder.onchange = () => localStorage.setItem('panel-color-order', colorOrder.value);

function setTransport(value) {
  transport = value === 'bluetooth' ? 'bluetooth' : 'usb';
  localStorage.setItem('board-transport', transport);
  $('transport').value = transport;
  $('board-transport').value = transport;
}
setTransport(localStorage.getItem('board-transport'));
$('transport').onchange = () => setTransport($('transport').value);
$('board-transport').onchange = () => setTransport($('board-transport').value);

function updateUsbActions() {
  $('confirm-usb').disabled = !$('ports').value;
  $('test-colors').disabled = !$('ports').value;
  $('confirm-usb').textContent = mirrorControl ? '共有する画面を選ぶ'
    : connectPurpose === 'connect' ? '接続する' : '書き込む';
  $('usb-title').textContent = !mirrorControl && connectPurpose === 'connect'
    ? 'ESP32-LEDPROに接続' : 'ESP32-LEDPROに書き込む';
  $('test-colors').hidden = !!mirrorControl || connectPurpose !== 'write';
  $('scan-bluetooth').hidden = dialogKind !== 'known';
  $('device-label').textContent = dialogKind === 'usb' ? 'USBポート' : 'Bluetooth機器';
}

window.board.onPortChoices(({ request, ports }) => {
  const select = $('ports');
  const previous = select.value;
  usbRequest = request;
  if (panelWrite?.controller.signal.aborted) {
    choosePort();
    return;
  }
  dialogKind = 'usb';
  select.replaceChildren();
  if (!ports.length) select.add(new Option('USBポート未接続', ''));
  if (ports.length > 1) select.add(new Option('ポートを選択', ''));
  for (const port of ports) select.add(new Option(port.label, port.id));
  if (ports.some(port => port.id === previous)) select.value = previous;
  updateUsbActions();
  if (!usbDialog.open) usbDialog.showModal();
});
window.board.onBluetoothChoices(({ request, devices }) => {
  if (!bluetoothSearch || panelWrite?.controller.signal.aborted) {
    window.board.chooseBluetooth(request, '');
    return;
  }
  const select = $('ports');
  const previous = select.value;
  bluetoothRequest = request;
  bluetoothSearch.seen ||= devices.length > 0;
  dialogKind = 'bluetooth';
  select.replaceChildren();
  if (!devices.length) select.add(new Option('掲示板を探しています…', ''));
  if (devices.length > 1) select.add(new Option('掲示板を選択', ''));
  for (const device of devices) select.add(new Option(device.label, device.id));
  if (devices.some(device => device.id === previous)) select.value = previous;
  updateUsbActions();
  if (!usbDialog.open) usbDialog.showModal();
});
// Answers whichever chooser is open: USB ports, Bluetooth devices or the remembered board.
function choosePort(id = '') {
  if (usbRequest) window.board.choosePort(usbRequest, id);
  if (bluetoothRequest) window.board.chooseBluetooth(bluetoothRequest, id);
  usbRequest = undefined;
  bluetoothRequest = undefined;
  if (!id) bluetoothSearch?.cancel();
  const answer = knownChoice;
  knownChoice = undefined;
  answer?.(id);
  if (usbDialog.open) usbDialog.close();
}
$('ports').onchange = updateUsbActions;
$('cancel-usb').onclick = () => choosePort();
usbDialog.oncancel = event => { event.preventDefault(); choosePort(); };
$('confirm-usb').onclick = () => {
  if (mirrorControl) {
    captureRequest = navigator.mediaDevices.getDisplayMedia({
      audio: false, video: { frameRate: { ideal: 8, max: 10 } },
    });
    captureRequest.catch(() => {});
  }
  choosePort($('ports').value);
};
$('test-colors').onclick = () => {
  sendingColorTest = true;
  choosePort($('ports').value);
};
$('scan-bluetooth').onclick = () => {
  const answer = knownChoice;
  knownChoice = undefined;
  answer?.('scan');
};
$('brightness').oninput = () => {
  $('brightness-value').textContent = `${Math.round(Number($('brightness').value) / 255 * 100)}%`;
};
function stopBoardOperation() {
  if (!panelWrite || panelWrite.committing || panelWrite.controller.signal.aborted) return;
  panelWrite.controller.abort();
  report('書き込みを停止中…');
  updateActions(current().grid.width, current().grid.height);
  choosePort();
}
$('send').onclick = () => {
  if (!panelWrite) {
    sendDisplay(false);
    return;
  }
  stopBoardOperation();
};
navigator.serial.addEventListener('disconnect', event => {
  if (lastPanelPort === event.target) lastPanelPort = undefined;
});

// Shows the remembered Bluetooth board in the write dialog instead of scanning again,
// because a connected board usually stops advertising.
function askKnownDevice(device) {
  dialogKind = 'known';
  const label = device.name || 'Bluetooth機器';
  $('ports').replaceChildren(new Option(isConnected(device) ? `${label}（接続中）` : label, 'known'));
  updateUsbActions();
  if (!usbDialog.open) usbDialog.showModal();
  return new Promise(resolve => { knownChoice = resolve; });
}

async function findBluetoothBoard() {
  const search = { seen: false, cancelled: false };
  const stopped = new Promise((_, reject) => {
    search.cancel = () => {
      search.cancelled = true;
      reject(new DOMException('The chooser was cancelled.', 'NotFoundError'));
    };
  });
  stopped.catch(() => {});
  bluetoothSearch = search;
  // Start the request first so it still runs inside the click's user activation.
  const request = requestBoard();
  request.catch(() => {});
  dialogKind = 'bluetooth';
  $('ports').replaceChildren(new Option('掲示板を探しています…', ''));
  updateUsbActions();
  if (!usbDialog.open) usbDialog.showModal();
  report('Bluetoothで掲示板を探しています…');
  try {
    return await Promise.race([request, stopped]);
  } catch (error) {
    if (error.name === 'NotFoundError' && !search.cancelled && !search.seen) {
      throw new Error('Bluetoothの掲示板が見つかりませんでした。掲示板の電源と、PCのBluetoothがオンになっているか確認してください。');
    }
    if (error.name === 'SecurityError') {
      throw new Error('Bluetoothで掲示板を探し始められませんでした。もう一度ボタンを押してください。');
    }
    throw error;
  } finally {
    if (bluetoothSearch === search) bluetoothSearch = undefined;
    if (bluetoothRequest) window.board.chooseBluetooth(bluetoothRequest, '');
    bluetoothRequest = undefined;
    if (usbDialog.open && dialogKind === 'bluetooth') usbDialog.close();
  }
}

function forgetBluetooth(device = bluetoothDevice) {
  disconnectBoard(device);
  if (bluetoothDevice === device) bluetoothDevice = undefined;
}

// Close the Bluetooth link when the editor closes, so Windows does not keep the board
// connected and the board advertises again for the next search.
window.addEventListener('pagehide', () => disconnectBoard(bluetoothDevice));

async function chooseTarget(kind, reuse) {
  if (kind === 'usb') {
    let port = reuse ? lastPanelPort : undefined;
    port ??= await navigator.serial.requestPort();
    return {
      run: work => withPort(port, work),
      keep() { lastPanelPort = port; },
      drop() { if (lastPanelPort === port) lastPanelPort = undefined; },
    };
  }
  let device = bluetoothDevice;
  if (device && !reuse) {
    const answer = await askKnownDevice(device);
    if (answer === 'scan') {
      forgetBluetooth(device);
      device = undefined;
    } else if (answer !== 'known') {
      throw new DOMException('The chooser was cancelled.', 'NotFoundError');
    }
  }
  device ??= await findBluetoothBoard();
  bluetoothDevice = device;
  return {
    run: work => withBluetooth(device, work),
    keep() {},
    drop(error) {
      // Board replies such as EMPTY or BUSY keep the connection; link failures choose again next time.
      if (!String(error?.cause).startsWith('LED64/')) forgetBluetooth(device);
    },
  };
}

// Runs one exclusive board operation over the chosen transport.
async function useBoard({ reuse, purpose, stopped = '書き込みを停止しました' }, work) {
  if (panelWrite || mirrorControl) return;
  const operation = { controller: new AbortController(), committing: false };
  const { signal } = operation.controller;
  panelWrite = operation;
  connectPurpose = purpose;
  const options = { signal, willCommit() {
    operation.committing = true;
    report('掲示板で保存を確定中…');
    updateActions(current().grid.width, current().grid.height);
  } };
  sendingColorTest = false;
  const kind = transport;
  updateActions(current().grid.width, current().grid.height);
  let target;
  try {
    try {
      target = await chooseTarget(kind, reuse);
    } catch (error) {
      if (!signal.aborted && error.name === 'NotFoundError') {
        report(kind === 'usb' ? 'USBポートの選択をキャンセルしました' : 'Bluetooth機器の選択をキャンセルしました');
        return;
      }
      throw error;
    }
    signal.throwIfAborted();
    await target.run(link => work(link, signal, options));
    target.keep();
  } catch (error) {
    if (signal.aborted) {
      report(stopped);
    } else {
      target?.drop(error);
      report(error.message, true);
    }
  } finally {
    panelWrite = undefined;
    connectPurpose = undefined;
    updateActions(current().grid.width, current().grid.height);
  }
}

async function sendDisplay(reusePort) {
  if (panelWrite || mirrorControl || current().grid.width !== 64 || current().grid.height !== 64) return;
  const { frames } = state;
  await useBoard({ reuse: reusePort, purpose: 'write' }, async (link, signal, options) => {
    report(`掲示板に書き込み中（${frames.length}フレーム）…`);
    if (sendingColorTest) {
      await sendFrames(link, [rgbTestFrame()], Number($('brightness').value), 'RGB', undefined, options);
      report('RGB見本を書き込みました。掲示板の左からの色順を確認してください');
    } else {
      await sendFrames(link, frames, Number($('brightness').value), colorOrder.value,
        (sent, total) => {
          if (!signal.aborted) report(`掲示板に書き込み中  ${sent} / ${total} フレーム`);
        }, options);
      report('掲示板に表示を保存しました');
    }
  });
}

const boardDialog = $('board-dialog');
let boardPresets;

function presetLabel(slot) {
  const name = boardPresets?.slots[slot - 1]?.name;
  return name ? `プリセット${slot}「${name}」` : `プリセット${slot}`;
}

function renderBoardPresets() {
  const busy = !!panelWrite || !!mirrorControl;
  const { width, height } = current().grid;
  $('board-load').disabled = busy;
  $('board-normal').disabled = busy;
  const count = boardPresets?.slots.length ?? presetSlots;
  const cell = text => {
    const item = document.createElement('td');
    item.textContent = text;
    return item;
  };
  const button = (label, disabled, action) => {
    const item = document.createElement('button');
    item.type = 'button';
    item.textContent = label;
    item.disabled = disabled;
    item.onclick = action;
    return item;
  };
  const rows = [];
  for (let slot = 1; slot <= count; slot++) {
    const preset = boardPresets?.slots[slot - 1];
    const row = document.createElement('tr');
    if (boardPresets?.active === slot) row.className = 'active';
    const name = cell(!boardPresets ? '未確認' : preset ? preset.name || '（名前なし）' : '空き');
    if (!preset) name.className = 'empty';
    if (preset?.name) name.title = preset.name;
    const actions = document.createElement('td');
    actions.append(
      button('今の表示を登録', busy || width !== 64 || height !== 64, () => registerBoardPreset(slot)),
      button('取り込んで編集', busy || !preset, () => importBoardPreset(slot)),
      button('表示', busy || !preset, () => showBoardPreset(slot)),
      button('名前を変える', busy || !preset, () => renameBoardPreset(slot)),
      button('削除', busy || !preset, () => deleteBoardPreset(slot)),
    );
    row.append(cell(String(slot)), name,
      cell(preset ? (preset.animated ? `動画 ${preset.frames}フレーム` : '静止画') : ''), actions);
    rows.push(row);
  }
  $('board-slots').tBodies[0].replaceChildren(...rows);
  const active = boardPresets?.active;
  $('board-active').textContent = !boardPresets
    ? '「基板から読み込む」で、基板に登録したプリセットを確認できます。'
    : `基板の表示: ${active ? presetLabel(active) : '通常の表示'}`;
}

function ask({ title, message = '', value, confirm = 'OK' }) {
  const dialog = $('ask-dialog');
  $('ask-title').textContent = title;
  $('ask-message').textContent = message;
  $('ask-message').hidden = !message;
  $('ask-field').hidden = value === undefined;
  $('ask-value').value = value ?? '';
  $('confirm-ask').textContent = confirm;
  return new Promise(resolve => {
    const finish = result => {
      dialog.close();
      resolve(result);
    };
    $('ask-form').onsubmit = event => {
      event.preventDefault();
      finish(value === undefined ? '' : $('ask-value').value);
    };
    $('cancel-ask').onclick = () => finish(null);
    dialog.oncancel = event => {
      event.preventDefault();
      finish(null);
    };
    dialog.showModal();
    if (value !== undefined) $('ask-value').select();
  });
}

async function askPresetName(title, initial) {
  const answer = await ask({
    title, value: initial, confirm: '決定',
    message: `名前はUTF-8で${presetNameBytes}バイト（日本語ならおよそ16文字）までです。`,
  });
  return answer === null ? null : fitName(answer.trim());
}

const shortened = truncated => (truncated ? `（名前が${presetNameBytes}バイトを超えたため短くしました）` : '');

function boardTask(purpose, work) {
  return useBoard({ reuse: true, purpose, stopped: '基板の操作を停止しました' }, work);
}

async function refreshBoard(link, signal) {
  boardPresets = await listPresets(link, { signal });
}

function loadBoardPresets() {
  return boardTask('connect', async (link, signal) => {
    report('基板のプリセットを読み込み中…');
    boardPresets = await listPresets(link, { signal });
    report(`基板のプリセットを読み込みました（${boardPresets.slots.filter(Boolean).length}件）`);
  });
}

const presetContents = preset => (preset.animated ? `動画 ${preset.frames}フレーム` : '静止画');

// Reads the slot list from the board again, and asks before replacing a filled slot.
async function confirmOverwrite(slot) {
  let checked = false;
  await boardTask('connect', async (link, signal) => {
    report(`基板のプリセット${slot}を確認中…`);
    await refreshBoard(link, signal);
    checked = true;
  });
  if (!checked) return false;
  const preset = boardPresets.slots[slot - 1];
  if (!preset) return true;
  const answer = await ask({
    title: 'プリセットを上書き', confirm: '上書き',
    message: `${presetLabel(slot)}（${presetContents(preset)}）が登録されています。` +
      '今の表示で上書きすると、元の内容は戻せません。先に「取り込んで編集」でPCに読み込めば、編集して登録し直せます。',
  });
  if (answer === null) report(`${presetLabel(slot)}への登録を取りやめました`);
  return answer !== null;
}

async function registerBoardPreset(slot) {
  if (panelWrite || mirrorControl) return;
  if (!await confirmOverwrite(slot)) return;
  const answer = await askPresetName(`プリセット${slot}に今の表示を登録`,
    boardPresets?.slots[slot - 1]?.name || `プリセット${slot}`);
  if (!answer || current().grid.width !== 64 || current().grid.height !== 64) return;
  const { frames } = state;
  await boardTask('preset', async (link, signal, options) => {
    report(`基板のプリセット${slot}に書き込み中（${frames.length}フレーム）…`);
    await sendPreset(link, slot, answer.name, frames, Number($('brightness').value), colorOrder.value,
      (sent, total) => {
        if (!signal.aborted) report(`基板のプリセット${slot}に書き込み中  ${sent} / ${total} フレーム`);
      }, options);
    await refreshBoard(link, signal);
    report(`今の表示を${presetLabel(slot)}として基板に登録しました${shortened(answer.truncated)}`);
  });
}

function importBoardPreset(slot) {
  if (panelWrite || mirrorControl) return;
  const label = presetLabel(slot);
  return boardTask('connect', async (link, signal) => {
    report(`基板から${label}を読み込み中…`);
    const bytes = await readPreset(link, slot, {
      signal,
      progress(done, total) {
        if (!signal.aborted) report(`基板から${label}を読み込み中  ${Math.round(done / total * 100)}%`);
      },
    });
    const { brightness, frames } = decodePresetFile(bytes, colorOrder.value);
    setState(frames, 0);
    $('brightness').value = String(brightness);
    $('brightness').oninput();
    boardDialog.close();
    report(`${label}をエディタに取り込みました（${presetContents(boardPresets?.slots[slot - 1] ??
      { animated: frames.length > 1, frames: frames.length })}、明るさ${$('brightness-value').textContent}）。` +
      '編集したら「基板のプリセット…」から同じ番号に登録し直せます。元に戻す（↶）で取り込む前の表示に戻せます');
  });
}

function showBoardPreset(slot) {
  return boardTask('connect', async (link, signal) => {
    await showPreset(link, slot, { signal });
    await refreshBoard(link, signal);
    report(slot ? `基板に${presetLabel(slot)}を表示しました` : '基板を通常の表示に戻しました');
  });
}

async function renameBoardPreset(slot) {
  if (panelWrite || mirrorControl) return;
  const answer = await askPresetName(`プリセット${slot}の名前を変える`, boardPresets?.slots[slot - 1]?.name ?? '');
  if (!answer) return;
  await boardTask('connect', async (link, signal) => {
    await renamePreset(link, slot, answer.name, { signal });
    await refreshBoard(link, signal);
    report(`プリセット${slot}の名前を「${answer.name}」に変えました${shortened(answer.truncated)}`);
  });
}

async function deleteBoardPreset(slot) {
  if (panelWrite || mirrorControl) return;
  const label = presetLabel(slot);
  const answer = await ask({
    title: 'プリセットを削除', confirm: '削除',
    message: `基板から${label}を削除します。元に戻せません。`,
  });
  if (answer === null) return;
  await boardTask('connect', async (link, signal) => {
    await deletePreset(link, slot, { signal });
    await refreshBoard(link, signal);
    report(`基板から${label}を削除しました`);
  });
}

$('board-presets').onclick = () => {
  $('board-status').textContent = '';
  renderBoardPresets();
  boardDialog.showModal();
};
$('board-close').onclick = () => boardDialog.close();
$('board-stop').onclick = stopBoardOperation;
$('board-load').onclick = loadBoardPresets;
$('board-normal').onclick = () => showBoardPreset(0);

const screenDialog = $('screen-dialog');
let screenRequest;
window.board.onScreenChoices(({ request, sources }) => {
  const select = $('screens');
  screenRequest = request;
  select.replaceChildren(new Option(sources.length ? '共有する画面を選択' : '共有できる画面がありません', ''));
  for (const source of sources) select.add(new Option(source.name, source.id));
  $('confirm-screen').disabled = true;
  if (!screenDialog.open) screenDialog.showModal();
});
function chooseScreen(id = '') {
  if (!screenRequest) return;
  window.board.chooseScreen(screenRequest, id);
  screenRequest = undefined;
  screenDialog.close();
}
$('screens').onchange = () => { $('confirm-screen').disabled = !$('screens').value; };
$('cancel-screen').onclick = () => chooseScreen();
$('confirm-screen').onclick = () => chooseScreen($('screens').value);
screenDialog.oncancel = event => { event.preventDefault(); chooseScreen(); };

const cropDialog = $('crop-dialog');
const cropPreview = $('crop-preview');
const cropImage = $('crop-image');
const cropBox = $('crop-box');

function selectMirrorCrop(video, signal) {
  signal.throwIfAborted();
  const scale = Math.min(1, 700 / video.videoWidth, 440 / video.videoHeight);
  cropImage.width = Math.max(1, Math.round(video.videoWidth * scale));
  cropImage.height = Math.max(1, Math.round(video.videoHeight * scale));
  cropImage.getContext('2d').drawImage(video, 0, 0, cropImage.width, cropImage.height);
  return new Promise((resolve, reject) => {
    const controls = new AbortController();
    const options = { signal: controls.signal };
    let region;
    let start;
    function updateRegion(next) {
      region = next;
      cropBox.hidden = !region;
      $('reset-crop').disabled = !region;
      $('confirm-crop').textContent = region ? '選んだ範囲を映す' : '画面全体を映す';
      if (!region) return;
      cropBox.style.left = `${region.x * 100}%`;
      cropBox.style.top = `${region.y * 100}%`;
      cropBox.style.width = `${region.width * 100}%`;
      cropBox.style.height = `${region.height * 100}%`;
    }
    function finish(error) {
      controls.abort();
      cropDialog.close();
      cropImage.width = 0;
      cropImage.height = 0;
      if (error) reject(error);
      else resolve(region);
    }
    function relativePoint(event, bounds) {
      return { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
    }
    cropPreview.addEventListener('pointerdown', event => {
      if (event.button !== 0 || start) return;
      const bounds = cropPreview.getBoundingClientRect();
      start = relativePoint(event, bounds);
      cropPreview.setPointerCapture(event.pointerId);
      updateRegion(null);
    }, options);
    const move = event => {
      if (!start || !cropPreview.hasPointerCapture(event.pointerId)) return;
      const bounds = cropPreview.getBoundingClientRect();
      updateRegion(squareSelection(start, relativePoint(event, bounds), bounds.width, bounds.height));
    };
    cropPreview.addEventListener('pointermove', move, options);
    cropPreview.addEventListener('pointerup', move, options);
    cropPreview.addEventListener('lostpointercapture', () => { start = undefined; }, options);
    $('reset-crop').addEventListener('click', () => updateRegion(null), options);
    $('confirm-crop').addEventListener('click', () => finish(), options);
    $('cancel-crop').addEventListener('click', () => finish(new DOMException('', 'AbortError')), options);
    cropDialog.addEventListener('cancel', event => {
      event.preventDefault();
      finish(new DOMException('', 'AbortError'));
    }, options);
    signal.addEventListener('abort', () => finish(signal.reason), options);
    updateRegion(null);
    cropDialog.showModal();
  });
}

$('mirror').onclick = async () => {
  if (mirrorControl) {
    mirrorControl.abort();
    return;
  }
  if (panelWrite) return;
  const controller = new AbortController();
  mirrorControl = controller;
  updateActions(current().grid.width, current().grid.height);
  let stream;
  let target;
  const video = document.createElement('video');
  video.muted = true;
  const kind = transport;
  try {
    // The chooser's confirm button also asks for the screen to share (see confirm-usb).
    target = await chooseTarget(kind, false);
    if (!captureRequest) return;
    stream = await captureRequest;
    controller.signal.throwIfAborted();
    for (const track of stream.getVideoTracks()) track.addEventListener('ended', () => controller.abort(), { once: true });
    video.srcObject = stream;
    await video.play();
    if (!video.videoWidth || !video.videoHeight) throw new Error('共有した画面のプレビューを取得できませんでした。');
    const region = await selectMirrorCrop(video, controller.signal);
    controller.signal.throwIfAborted();
    report('掲示板と接続中…');
    const via = kind === 'usb' ? 'USB' : 'Bluetooth';
    let since;
    let shown = 0;
    // Shows the frame rate the board confirmed, averaged over about two seconds.
    const countFrame = now => {
      since ??= now;
      shown++;
      if (now - since < 2000) return;
      report(`画面を掲示板にミラーリング中（${via}、毎秒${(shown * 1000 / (now - since)).toFixed(1)}フレーム）`);
      since = now;
      shown = 0;
    };
    await target.run(link => sendMirror(link, Number($('brightness').value), colorOrder.value,
      () => readMirroredFrame(video, region), controller.signal, () => {
        report(`画面を掲示板にミラーリング中（${via}）`);
      }, countFrame));
    target.keep();
    report('画面ミラーリングを終了しました');
  } catch (error) {
    if (['NotFoundError', 'NotAllowedError', 'AbortError'].includes(error.name) || controller.signal.aborted) {
      report('画面ミラーリングを終了しました');
    } else {
      target?.drop(error);
      report(error.message, true);
    }
  } finally {
    video.srcObject = null;
    if (stream) for (const track of stream.getTracks()) track.stop();
    else captureRequest?.then(started => started.getTracks().forEach(track => track.stop()), () => {});
    captureRequest = undefined;
    mirrorControl = undefined;
    updateActions(current().grid.width, current().grid.height);
  }
};

document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && stamp) { stamp = undefined; render(); }
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
  const key = event.key.toLowerCase();
  const preset = presetButtons.find(button => button.dataset.preset === key);
  if (preset && !event.shiftKey && !document.querySelector('dialog[open]')) {
    event.preventDefault();
    if (!event.repeat) preset.click();
    return;
  }
  if (key === 'z' && !event.target.matches('input, textarea')) {
    event.preventDefault();
    if (event.shiftKey) travel(future, history);
    else travel(history, future);
  } else if (key === 's' || key === 'o') {
    event.preventDefault();
    $(key === 's' ? 'save' : 'open').click();
  }
});

render();
readPresets().then(records => {
  for (const { slot, project } of records) presets.set(slot, decodeProject(project));
}).catch(error => {
  report(`登録した表示を読み込めませんでした。 ${error.message}`, true);
}).finally(() => {
  presetsLoaded = true;
  updateActions(current().grid.width, current().grid.height);
});
