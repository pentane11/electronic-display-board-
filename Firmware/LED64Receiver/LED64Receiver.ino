#include <Arduino.h>
#include <ESP32-HUB75-MatrixPanel-I2S-DMA.h>
#include <LittleFS.h>
#include <NimBLEDevice.h>
#include <Preferences.h>
#include <esp_bt.h>
#include <esp_timer.h>
#include <freertos/FreeRTOS.h>
#include <freertos/stream_buffer.h>
#include <soc/i2s_reg.h>
#include <soc/soc.h>
#include <stdarg.h>

namespace {
constexpr int kWidth = 64;
constexpr int kHeight = 64;
constexpr size_t kFrameBytes = kWidth * kHeight * 3;
constexpr size_t kAnimationFrameBytes = kWidth * kHeight * 2;
constexpr size_t kTrueColorFrameBytes = kWidth * kHeight * 3;
constexpr size_t kLiveFrameBytes = kWidth * kHeight;
constexpr size_t kAnimationHeaderBytes = 8;
constexpr size_t kStillFileBytes = 2 + 4 + kFrameBytes;
constexpr unsigned int kMaxFrames = 96;
constexpr unsigned int kMinFrameMilliseconds = 1;
constexpr unsigned int kMaxFrameMilliseconds = 60000;
constexpr unsigned long kPanelHandoffTimeoutMs = 100;
// Brightness is the panel's 0-255 output enable level; 255 is 100 %.
constexpr unsigned int kMinBrightness = 8;
constexpr unsigned int kMaxBrightness = 255;
// Bits per color that the panel scan shows. Input colors stay 8 bits per color, and the
// extra bits keep dark shades apart after the library's CIE 1931 lightness correction.
constexpr uint8_t kPanelColorDepthBits = 12;
// LittleFS needs a few free blocks besides the file data while a draft is written.
constexpr size_t kStorageMarginBytes = 16 * 1024;
// Animation files store the frame layout in header byte 7. Every frame starts with a
// 2-byte duration. RGB565 frames then hold 8192 bytes and fixed RGB888 frames 12288 bytes.
// Sized RGB888 frames hold a 2-byte size and the payload: the 12288 raw bytes, or
// run-length data that is always shorter than that. New 24-bit animations use the sized layout.
constexpr uint8_t kRgb565 = 0;
constexpr uint8_t kRgb888 = 1;
constexpr uint8_t kRgb888Sized = 2;
// A run is a count (1-255) and one RGB888 color.
constexpr size_t kRunBytes = 4;
constexpr char kFramePath[] = "/led64-v1.bin";
constexpr char kTemporaryPath[] = "/led64-v1.tmp";
constexpr char kAnimationPath[] = "/scene.bin";
constexpr char kAnimationTemp[] = "/scene.tmp";
constexpr uint8_t kAnimationMagic[] = {'L', 'E', 'D', '2'};

constexpr int kPresetCount = 8;
constexpr size_t kMaxNameBytes = 48;
constexpr size_t kCommandBytes = 192;
// READ sends a preset file back in blocks. Each DATA line carries 96 bytes as 128 base64
// characters, so it fits in a reply line.
constexpr size_t kReadLineBytes = 96;
constexpr size_t kReadBlockBytes = kReadLineBytes * 16;
constexpr int kNormalView = 0;
// ESP32-LEDPRO switches: SW3 is GPIO35 and SW1 (LOAD) is GPIO0. Both have external
// pull-up resistors and read low while pressed.
constexpr int kNextButtonPin = 35;
constexpr int kPreviousButtonPin = 0;
constexpr unsigned long kDebounceMs = 40;
constexpr size_t kBleBufferBytes = 4096;
constexpr TickType_t kBleWriteWait = pdMS_TO_TICKS(3000);
// The board checks Bluetooth once a second. Advertising that stopped without a connection
// starts again, and a connection that sends nothing for two minutes is closed so that
// another PC, or the same PC after the editor closed, can find the board again.
constexpr unsigned long kBleCheckMs = 1000;
constexpr unsigned long kBleIdleMs = 120000;
constexpr char kServiceUUID[] = "6E400001-B5A3-F393-E0A9-E50E24DCCA9E";
constexpr char kReceiveUUID[] = "6E400002-B5A3-F393-E0A9-E50E24DCCA9E";
constexpr char kTransmitUUID[] = "6E400003-B5A3-F393-E0A9-E50E24DCCA9E";

enum class Reception { none, still, animation, live, presetStill };
enum class Source { usb, ble };

struct Input {
  char command[kCommandBytes];
  size_t length = 0;
  bool discard = false;
};

struct Button {
  int pin;
  int direction;
  bool reading;
  bool stable;
  unsigned long changedAt;
};

MatrixPanel_I2S_DMA* matrix = nullptr;
bool panelReady = false;
bool storageReady = false;
fs::LittleFSFS animationStorage;
bool animationReady = false;
fs::LittleFSFS presetStorage;
bool presetReady = false;
Preferences settings;
bool settingsReady = false;
bool hasFrame = false;
uint32_t activeCRC = 0;
const char* command = "";
Input usbInput;
Input bleInput;
Source replySource = Source::usb;
Source receivingSource = Source::usb;
uint8_t frame[kFrameBytes];
size_t received = 0;
Reception receiving = Reception::none;
unsigned long receptionStarted = 0;
uint32_t expectedCRC = 0;
unsigned int brightness = 64;
unsigned int swapGreenBlue = 0;

File draft;
Source draftSource = Source::usb;
int draftSlot = 0;
uint8_t draftName[kMaxNameBytes];
size_t draftNameLength = 0;
unsigned int draftFrames = 0;
unsigned int writtenFrames = 0;
unsigned int frameDuration = 0;
uint8_t draftFormat = kRgb565;
size_t draftFrameBytes = kAnimationFrameBytes;
unsigned long draftActivity = 0;
bool holdingAnimationFrame = false;
int pendingSlot = 0;
unsigned int pendingBrightness = 64;
unsigned int pendingSwap = 0;
File playing;
unsigned int playingFrames = 0;
unsigned int playingIndex = 0;
bool playingSwap = false;
uint8_t playingFormat = kRgb565;
int64_t nextFrameTimeUs = 0;
unsigned int preparedFrameMilliseconds = 0;
int64_t cycleStartedUs = 0;
int64_t lastCycleUs = 0;
unsigned int cycleRequestedMs = 0;
unsigned int lastCycleRequestedMs = 0;
bool liveActive = false;
Source liveSource = Source::usb;
bool liveSwap = false;
size_t livePacketBytes = 0;
unsigned long liveActivity = 0;
int activeView = kNormalView;

Button buttons[] = {
    {kNextButtonPin, 1, false, false, 0},
    {kPreviousButtonPin, -1, false, false, 0},
};

NimBLEServer* bleServer = nullptr;
NimBLECharacteristic* bleTransmit = nullptr;
StreamBufferHandle_t bleReceived = nullptr;
volatile bool bleConnected = false;
volatile bool bleDisconnected = false;
volatile uint16_t bleConnection = 0;
volatile unsigned long bleActivity = 0;
volatile int bleDisconnectReason = 0;
unsigned long bleChecked = 0;
unsigned int bleAdvertisingRestarts = 0;
unsigned int bleIdleDisconnects = 0;

bool validBrightness(unsigned int level) { return level >= kMinBrightness && level <= kMaxBrightness; }

// BEGIN may end with the color bits of the frames: 16 for RGB565 (the default) or 24 for RGB888.
bool animationFormat(unsigned int bits, uint8_t& format) {
  if (bits != 16 && bits != 24) return false;
  format = bits == 24 ? kRgb888Sized : kRgb565;
  return true;
}

size_t animationFrameBytes(uint8_t format) { return format == kRgb565 ? kAnimationFrameBytes : kTrueColorFrameBytes; }

bool validRunBytes(size_t size) { return size >= kRunBytes && size < kTrueColorFrameBytes && size % kRunBytes == 0; }

// Checks that run-length data covers exactly one frame.
bool validRuns(const uint8_t* runs, size_t size) {
  size_t pixels = 0;
  for (size_t offset = 0; offset < size; offset += kRunBytes) {
    if (runs[offset] == 0) return false;
    pixels += runs[offset];
  }
  return pixels == kWidth * kHeight;
}

uint32_t checksum(const uint8_t* bytes, size_t count) {
  uint32_t crc = 0xFFFFFFFF;
  for (size_t index = 0; index < count; ++index) {
    crc ^= bytes[index];
    for (int bit = 0; bit < 8; ++bit) {
      crc = (crc >> 1) ^ ((crc & 1) ? 0xEDB88320 : 0);
    }
  }
  return crc ^ 0xFFFFFFFF;
}

void bleSend(const char* text, size_t length) {
  if (!bleConnected || bleTransmit == nullptr) return;
  const uint16_t mtu = bleServer->getPeerMTU(bleConnection);
  size_t chunk = mtu > 23 ? mtu - 3 : 20;
  if (chunk > 180) chunk = 180;
  for (size_t offset = 0; offset < length; offset += chunk) {
    const size_t count = min(chunk, length - offset);
    // READ sends many lines at once. When the stack has no buffer left, wait instead of dropping a line.
    for (int attempt = 0; attempt < 100 && bleConnected; ++attempt) {
      if (bleTransmit->notify(reinterpret_cast<const uint8_t*>(text + offset), count, bleConnection)) break;
      delay(2);
    }
  }
}

// Replies go back to the transport that sent the current command.
void reply(const char* format, ...) {
  char line[kCommandBytes];
  va_list arguments;
  va_start(arguments, format);
  int length = vsnprintf(line, sizeof(line) - 1, format, arguments);
  va_end(arguments);
  if (length < 0) return;
  if (length > static_cast<int>(sizeof(line)) - 2) length = sizeof(line) - 2;
  line[length++] = '\n';
  line[length] = '\0';
  if (replySource == Source::usb) Serial.write(reinterpret_cast<const uint8_t*>(line), length);
  else bleSend(line, length);
}

bool waitForPanelScan(uint32_t previousDescriptor) {
  const unsigned long started = millis();
  do {
    const uint32_t descriptor = REG_READ(I2S_OUT_EOF_DES_ADDR_REG(ESP32_I2S_DEVICE));
    if (descriptor != 0 && descriptor != previousDescriptor) return true;
    delay(1);
  } while (millis() - started < kPanelHandoffTimeoutMs);
  return false;
}

bool presentPanelBuffer() {
  const uint32_t previousDescriptor = REG_READ(I2S_OUT_EOF_DES_ADDR_REG(ESP32_I2S_DEVICE));
  matrix->flipDMABuffer();
  // The ESP32 driver queues the switch and immediately gives the old draw buffer back to us.
  // A scan ending on the new chain confirms the old buffer can be drawn into again.
  panelReady = waitForPanelScan(previousDescriptor);
  return panelReady;
}

bool showFrame(unsigned int level, bool swap) {
  matrix->setBrightness8(level);
  size_t offset = 0;
  for (int y = 0; y < kHeight; ++y) {
    for (int x = 0; x < kWidth; ++x) {
      const uint8_t red = frame[offset++];
      const uint8_t green = frame[offset++];
      const uint8_t blue = frame[offset++];
      matrix->drawPixelRGB888(x, y, red, swap ? blue : green, swap ? green : blue);
    }
  }
  return presentPanelBuffer();
}

// Still files hold brightness, swap flag, CRC-32 and the RGB888 pixels.
bool readStill(fs::FS& storage, const char* path, uint8_t stored[2], uint32_t& savedCRC) {
  File file = storage.open(path, FILE_READ);
  return file && file.size() == kStillFileBytes &&
         file.read(stored, 2) == 2 &&
         file.read(reinterpret_cast<uint8_t*>(&savedCRC), sizeof(savedCRC)) == sizeof(savedCRC) &&
         file.read(frame, sizeof(frame)) == sizeof(frame) &&
         validBrightness(stored[0]) && stored[1] <= 1 &&
         checksum(frame, sizeof(frame)) == savedCRC;
}

bool readFrame() {
  uint8_t stored[2];
  uint32_t savedCRC = 0;
  if (!readStill(LittleFS, kFramePath, stored, savedCRC)) return false;
  brightness = stored[0];
  swapGreenBlue = stored[1];
  activeCRC = savedCRC;
  return true;
}

bool writeStill(fs::FS& storage, const char* temporary, const char* path, unsigned int level,
                unsigned int swap, uint32_t crc) {
  File file = storage.open(temporary, FILE_WRITE);
  if (!file) return false;
  const uint8_t stored[] = {static_cast<uint8_t>(level), static_cast<uint8_t>(swap)};
  const bool wroteAll =
      file.write(stored, sizeof(stored)) == sizeof(stored) &&
      file.write(reinterpret_cast<const uint8_t*>(&crc), sizeof(crc)) == sizeof(crc) &&
      file.write(frame, sizeof(frame)) == sizeof(frame);
  file.close();
  if (wroteAll && storage.rename(temporary, path)) return true;
  storage.remove(temporary);
  return false;
}

bool saveFrame() {
  return writeStill(LittleFS, kTemporaryPath, kFramePath, brightness, swapGreenBlue, expectedCRC);
}

bool prepareNextFrame() {
  if (playingIndex == playingFrames) {
    playingIndex = 0;
    if (!playing.seek(kAnimationHeaderBytes)) return false;
  }
  uint8_t duration[2];
  if (playing.read(duration, sizeof(duration)) != sizeof(duration)) return false;
  const unsigned int milliseconds = duration[0] | (duration[1] << 8);
  if (milliseconds < kMinFrameMilliseconds || milliseconds > kMaxFrameMilliseconds) return false;

  // Read a few rows at a time so playback does not need a whole-frame buffer in RAM.
  constexpr int kRowsPerRead = 4;
  uint8_t rows[kWidth * kRowsPerRead * 3];
  size_t size = animationFrameBytes(playingFormat);
  if (playingFormat == kRgb888Sized) {
    uint8_t stored[2];
    if (playing.read(stored, sizeof(stored)) != sizeof(stored)) return false;
    size = stored[0] | (stored[1] << 8);
    if (size != kTrueColorFrameBytes && !validRunBytes(size)) return false;
  }
  if (playingFormat == kRgb888Sized && size != kTrueColorFrameBytes) {
    // Run-length frames are drawn while they are read, a buffer of runs at a time.
    size_t pixel = 0;
    for (size_t done = 0; done < size;) {
      const size_t count = min(sizeof(rows), size - done);
      if (playing.read(rows, count) != count) return false;
      for (size_t offset = 0; offset < count; offset += kRunBytes) {
        const unsigned int length = rows[offset];
        if (length == 0 || pixel + length > kWidth * kHeight) return false;
        const uint8_t red = rows[offset + 1];
        const uint8_t green = rows[offset + 2];
        const uint8_t blue = rows[offset + 3];
        for (unsigned int index = 0; index < length; ++index, ++pixel) {
          matrix->drawPixelRGB888(pixel % kWidth, pixel / kWidth, red, playingSwap ? blue : green,
                                  playingSwap ? green : blue);
        }
      }
      done += count;
    }
    if (pixel != kWidth * kHeight) return false;
    ++playingIndex;
    preparedFrameMilliseconds = milliseconds;
    return true;
  }
  const size_t pixelBytes = playingFormat == kRgb565 ? 2 : 3;
  const size_t readBytes = kWidth * kRowsPerRead * pixelBytes;
  for (int top = 0; top < kHeight; top += kRowsPerRead) {
    if (playing.read(rows, readBytes) != readBytes) return false;
    size_t offset = 0;
    for (int y = top; y < top + kRowsPerRead; ++y) {
      for (int x = 0; x < kWidth; ++x) {
        uint8_t red, green, blue;
        if (playingFormat != kRgb565) {
          red = rows[offset];
          green = rows[offset + 1];
          blue = rows[offset + 2];
        } else {
          const uint16_t pixel = rows[offset] | (rows[offset + 1] << 8);
          MatrixPanel_I2S_DMA::color565to888(pixel, red, green, blue);
        }
        offset += pixelBytes;
        matrix->drawPixelRGB888(x, y, red, playingSwap ? blue : green, playingSwap ? green : blue);
      }
    }
  }
  ++playingIndex;
  preparedFrameMilliseconds = milliseconds;
  return true;
}

bool showPreparedFrame(int64_t scheduledStartUs) {
  const unsigned int duration = preparedFrameMilliseconds;
  const int64_t durationUs = static_cast<int64_t>(duration) * 1000;
  const int64_t nowUs = esp_timer_get_time();
  // Keep small scheduling delays from accumulating, but give a frame its full
  // time after an overrun of at least one frame. Always display frames in order.
  const int64_t startUs = nowUs - scheduledStartUs >= durationUs ? nowUs : scheduledStartUs;
  nextFrameTimeUs = startUs + durationUs;
  preparedFrameMilliseconds = 0;
  if (!presentPanelBuffer()) return false;
  if (playingIndex == 1) {
    const int64_t firstScanUs = esp_timer_get_time();
    if (cycleRequestedMs != 0) {
      lastCycleUs = firstScanUs - cycleStartedUs;
      lastCycleRequestedMs = cycleRequestedMs;
    }
    cycleStartedUs = firstScanUs;
    cycleRequestedMs = 0;
  }
  cycleRequestedMs += duration;
  return true;
}

// Checks that the frame records of a sized RGB888 animation end exactly at the end of the file.
bool validRecords(File& file, unsigned int frames) {
  size_t position = kAnimationHeaderBytes;
  for (unsigned int index = 0; index < frames; ++index) {
    uint8_t stored[4];
    if (!file.seek(position) || file.read(stored, sizeof(stored)) != sizeof(stored)) return false;
    const size_t size = stored[2] | (stored[3] << 8);
    if (size != kTrueColorFrameBytes && !validRunBytes(size)) return false;
    position += sizeof(stored) + size;
  }
  return position == file.size() && file.seek(kAnimationHeaderBytes);
}

bool playAnimation(fs::FS& storage, const char* path) {
  if (!panelReady) return false;
  playing.close();
  playing = storage.open(path, FILE_READ);
  uint8_t header[kAnimationHeaderBytes];
  if (!playing || playing.read(header, sizeof(header)) != sizeof(header) ||
      memcmp(header, kAnimationMagic, sizeof(kAnimationMagic)) != 0 ||
      header[4] < 2 || header[4] > kMaxFrames || !validBrightness(header[5]) || header[6] > 1 ||
      header[7] > kRgb888Sized ||
      (header[7] != kRgb888Sized &&
       playing.size() != sizeof(header) + header[4] * (animationFrameBytes(header[7]) + 2)) ||
      (header[7] == kRgb888Sized && !validRecords(playing, header[4]))) {
    playing.close();
    return false;
  }
  playingFormat = header[7];
  // Playback reads 4 rows at a time, so a small stdio buffer leaves more heap for Bluetooth.
  playing.setBufferSize(kWidth * 4 * (playingFormat == kRgb565 ? 2 : 3));
  playingFrames = header[4];
  playingIndex = 0;
  playingSwap = header[6];
  preparedFrameMilliseconds = 0;
  cycleRequestedMs = 0;
  lastCycleUs = 0;
  matrix->setBrightness8(header[5]);
  if (prepareNextFrame() && showPreparedFrame(esp_timer_get_time())) return true;
  playing.close();
  return false;
}

bool playSavedAnimation() {
  return animationReady && playAnimation(animationStorage, kAnimationPath);
}

void presetPath(char* path, int slot, const char* extension) {
  snprintf(path, 16, "/p%d.%s", slot, extension);
}

bool validSlot(int slot) { return slot >= 1 && slot <= kPresetCount; }

bool presetExists(int slot) {
  if (!presetReady || !validSlot(slot)) return false;
  char path[16];
  presetPath(path, slot, "bin");
  return presetStorage.exists(path);
}

// Reports whether a preset holds an animation and how many frames it has.
bool describePreset(int slot, bool& animated, unsigned int& frames) {
  char path[16];
  presetPath(path, slot, "bin");
  File file = presetStorage.open(path, FILE_READ);
  uint8_t header[kAnimationHeaderBytes];
  if (!file) return false;
  if (file.size() == kStillFileBytes) {
    animated = false;
    frames = 1;
    return true;
  }
  if (file.read(header, sizeof(header)) != sizeof(header) ||
      memcmp(header, kAnimationMagic, sizeof(kAnimationMagic)) != 0) return false;
  animated = true;
  frames = header[4];
  return true;
}

size_t readPresetName(int slot, uint8_t* name) {
  char path[16];
  presetPath(path, slot, "nam");
  File file = presetStorage.open(path, FILE_READ);
  if (!file) return 0;
  return file.read(name, kMaxNameBytes);
}

bool writePresetName(int slot, const uint8_t* name, size_t length) {
  char path[16];
  presetPath(path, slot, "nam");
  if (length == 0) {
    if (presetStorage.exists(path)) return presetStorage.remove(path);
    return true;
  }
  File file = presetStorage.open(path, FILE_WRITE);
  if (!file) return false;
  const bool wrote = file.write(name, length) == length;
  file.close();
  return wrote;
}

bool showPreset(int slot) {
  bool animated = false;
  unsigned int frames = 0;
  if (!presetExists(slot) || !describePreset(slot, animated, frames)) return false;
  char path[16];
  presetPath(path, slot, "bin");
  if (animated) return playAnimation(presetStorage, path);
  uint8_t stored[2];
  uint32_t crc = 0;
  return readStill(presetStorage, path, stored, crc) && showFrame(stored[0], stored[1]);
}

void rememberView(int view) {
  if (view == activeView) return;
  activeView = view;
  if (settingsReady) settings.putUChar("view", static_cast<uint8_t>(view));
}

bool showNormal() {
  hasFrame = storageReady && readFrame();
  if (playSavedAnimation() || !panelReady) return panelReady;
  if (hasFrame) return showFrame(brightness, swapGreenBlue);
  matrix->clearScreen();
  return presentPanelBuffer();
}

// Shows the normal saved display or a preset, and remembers the choice across restarts.
bool showView(int view) {
  if (!panelReady) return false;
  playing.close();
  const bool shown = view == kNormalView ? showNormal() : showPreset(view);
  if (shown) {
    holdingAnimationFrame = false;
    rememberView(view);
  }
  return shown;
}

void restoreSavedDisplay() {
  holdingAnimationFrame = false;
  if (!panelReady) return;
  if (!showView(activeView)) showView(kNormalView);
}

// Finds the next filled preset in the given direction, wrapping around. Returns 0 if none.
int stepPreset(int direction) {
  const int start = validSlot(activeView) ? activeView : direction > 0 ? 0 : kPresetCount + 1;
  for (int step = 1; step <= kPresetCount; ++step) {
    const int slot = ((start + direction * step - 1) % kPresetCount + kPresetCount) % kPresetCount + 1;
    if (presetExists(slot)) return slot;
  }
  return 0;
}

// While one connection is transferring, the other may only ask PING.
bool busyFor(Source source) {
  return (receiving != Reception::none && receivingSource != source) ||
         (draft && draftSource != source) || (liveActive && liveSource != source);
}

bool decodeHex(const char* hex, uint8_t* bytes, size_t capacity, size_t& length) {
  length = 0;
  if (strcmp(hex, "-") == 0) return true;
  const size_t digits = strlen(hex);
  if (digits % 2 != 0 || digits / 2 > capacity) return false;
  for (size_t index = 0; index < digits; index += 2) {
    char pair[3] = {hex[index], hex[index + 1], '\0'};
    if (!isxdigit(static_cast<unsigned char>(pair[0])) || !isxdigit(static_cast<unsigned char>(pair[1]))) {
      return false;
    }
    bytes[length++] = static_cast<uint8_t>(strtoul(pair, nullptr, 16));
  }
  return true;
}

void encodeHex(const uint8_t* bytes, size_t length, char* hex) {
  if (length == 0) {
    strcpy(hex, "-");
    return;
  }
  for (size_t index = 0; index < length; ++index) sprintf(hex + index * 2, "%02X", bytes[index]);
}

void encodeBase64(const uint8_t* bytes, size_t length, char* text) {
  static const char digits[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  size_t written = 0;
  for (size_t index = 0; index < length; index += 3) {
    const uint32_t value = bytes[index] << 16 | (index + 1 < length ? bytes[index + 1] << 8 : 0) |
                           (index + 2 < length ? bytes[index + 2] : 0);
    text[written++] = digits[value >> 18 & 63];
    text[written++] = digits[value >> 12 & 63];
    text[written++] = index + 1 < length ? digits[value >> 6 & 63] : '=';
    text[written++] = index + 2 < length ? digits[value & 63] : '=';
  }
  text[written] = '\0';
}

// Sends up to kReadBlockBytes of a preset file from `offset` as DATA lines, then
// "PART <slot> <offset> <length> <CRC-32 of the block> <file size>".
void sendPresetBlock(int slot, unsigned long offset) {
  static uint8_t block[kReadBlockBytes];
  char path[16];
  presetPath(path, slot, "bin");
  File file = presetStorage.open(path, FILE_READ);
  if (!file) {
    reply("LED64/4 ERROR STORAGE");
    return;
  }
  const size_t size = file.size();
  if (offset > size) {
    reply("LED64/4 ERROR COMMAND");
    return;
  }
  const size_t length = min(kReadBlockBytes, size - static_cast<size_t>(offset));
  if (!file.seek(offset) || file.read(block, length) != length) {
    reply("LED64/4 ERROR STORAGE");
    return;
  }
  char text[kReadLineBytes / 3 * 4 + 1];
  for (size_t position = 0; position < length; position += kReadLineBytes) {
    encodeBase64(block + position, min(kReadLineBytes, length - position), text);
    reply("LED64/4 DATA %s", text);
  }
  reply("LED64/4 PART %d %lu %u %08lX %u", slot, offset, static_cast<unsigned int>(length),
        static_cast<unsigned long>(checksum(block, length)), static_cast<unsigned int>(size));
}

void discardDraft() {
  draft.close();
  if (draftSlot == 0) {
    if (animationReady) animationStorage.remove(kAnimationTemp);
  } else if (presetReady) {
    char path[16];
    presetPath(path, draftSlot, "tmp");
    presetStorage.remove(path);
  }
  draftSlot = 0;
}

void abortDraft() {
  discardDraft();
  if (holdingAnimationFrame) restoreSavedDisplay();
}

const char* draftVersion() { return draftSlot == 0 ? "LED64/2" : "LED64/4"; }

void beginReception(Reception kind, uint32_t crc, Source source) {
  expectedCRC = crc;
  received = 0;
  receiving = kind;
  receivingSource = source;
  receptionStarted = millis();
}

void stopLive() {
  if (!liveActive) return;
  liveActive = false;
  if (receiving == Reception::live) receiving = Reception::none;
  restoreSavedDisplay();
}

void handleLiveCommand(Source source) {
  if (strcmp(command, "LED64/3 PING") == 0) {
    reply(panelReady ? "LED64/3 READY 64 64 STREAM" : "LED64/3 ERROR PANEL");
    return;
  }
  if (strcmp(command, "LED64/3 STOP") == 0) {
    stopLive();
    reply("LED64/3 STOPPED");
    return;
  }
  if (!panelReady) {
    reply("LED64/3 ERROR PANEL");
    return;
  }

  unsigned int requestedBrightness, requestedSwap, size;
  unsigned long crc;
  char extra;
  if (sscanf(command, "LED64/3 START %u %u %c", &requestedBrightness, &requestedSwap, &extra) == 2 &&
      validBrightness(requestedBrightness) && requestedSwap <= 1) {
    discardDraft();
    playing.close();
    matrix->setBrightness8(requestedBrightness);
    liveSwap = requestedSwap;
    liveActive = true;
    liveSource = source;
    liveActivity = millis();
    reply("LED64/3 OPEN");
  } else if (liveActive && sscanf(command, "LED64/3 FRAME %u %8lx %c", &size, &crc, &extra) == 2 &&
             size > 0 && size <= kLiveFrameBytes && size % 2 == 0) {
    livePacketBytes = size;
    liveActivity = millis();
    beginReception(Reception::live, static_cast<uint32_t>(crc), source);
  } else {
    reply("LED64/3 ERROR COMMAND");
  }
}

// Handles FRAME and COMMIT for an open animation draft (normal display or preset).
bool handleDraftCommand(const char* version) {
  unsigned int duration;
  unsigned long crc;
  char extra;
  unsigned int size = 0;
  char frameFormat[40];
  // RGB888 drafts may add the payload size; a size below 12288 bytes means run-length data.
  snprintf(frameFormat, sizeof(frameFormat), "%s FRAME %%u %%8lx %%u %%c", version);
  char commitCommand[24];
  snprintf(commitCommand, sizeof(commitCommand), "%s COMMIT", version);
  const bool ownsDraft = draft && strcmp(draftVersion(), version) == 0;
  const int fields = ownsDraft ? sscanf(command, frameFormat, &duration, &crc, &size, &extra) : 0;
  if (fields == 2) size = animationFrameBytes(draftFormat);
  const bool validSize =
      size == animationFrameBytes(draftFormat) || (draftFormat == kRgb888Sized && validRunBytes(size));
  if (ownsDraft && writtenFrames < draftFrames && (fields == 2 || fields == 3) && validSize &&
      duration >= kMinFrameMilliseconds && duration <= kMaxFrameMilliseconds) {
    frameDuration = duration;
    draftFrameBytes = size;
    draftActivity = millis();
    beginReception(Reception::animation, static_cast<uint32_t>(crc), replySource);
    return true;
  }
  if (!ownsDraft || strcmp(command, commitCommand) != 0 || writtenFrames != draftFrames) return false;

  draft.close();
  if (draftSlot == 0) {
    playing.close();
    if (!animationStorage.rename(kAnimationTemp, kAnimationPath)) {
      discardDraft();
      restoreSavedDisplay();
      reply(panelReady ? "LED64/2 ERROR STORAGE" : "LED64/2 ERROR PANEL");
    } else if (playSavedAnimation()) {
      holdingAnimationFrame = false;
      rememberView(kNormalView);
      reply("LED64/2 OK %u", playingFrames);
    } else {
      if (holdingAnimationFrame) restoreSavedDisplay();
      reply(panelReady ? "LED64/2 ERROR STORAGE" : "LED64/2 ERROR PANEL");
    }
    return true;
  }

  const int slot = draftSlot;
  const unsigned int frames = draftFrames;
  char temporary[16];
  char path[16];
  presetPath(temporary, slot, "tmp");
  presetPath(path, slot, "bin");
  if (activeView == slot) playing.close();
  if (!writePresetName(slot, draftName, draftNameLength) || !presetStorage.rename(temporary, path)) {
    discardDraft();
    if (activeView == slot) restoreSavedDisplay();
    reply("LED64/4 ERROR STORAGE");
    return true;
  }
  draftSlot = 0;
  if (activeView == slot) restoreSavedDisplay();
  reply("LED64/4 OK %d %u", slot, frames);
  return true;
}

// If both files cannot fit, stop playback and leave the last DMA frame visible.
// Loading a saved still here would overwrite the incoming frame before it is stored.
bool makeRoomForAnimation(size_t bytes) {
  const size_t needed = bytes + kStorageMarginBytes;
  const size_t used = animationStorage.usedBytes();
  const size_t total = animationStorage.totalBytes();
  if (used + needed <= total || !animationStorage.exists(kAnimationPath)) return true;
  if (activeView == kNormalView && playing) {
    playing.close();
    holdingAnimationFrame = true;
  }
  return animationStorage.remove(kAnimationPath);
}

void handleAnimationCommand() {
  if (strcmp(command, "LED64/2 PING") == 0) {
    if (!panelReady) reply("LED64/2 ERROR PANEL");
    else if (!animationReady) reply("LED64/2 ERROR STORAGE");
    else if (playing) reply("LED64/2 READY 64 64 PLAYING %u", playingFrames);
    else reply("LED64/2 READY 64 64 STILL");
    return;
  }
  if (!panelReady) {
    reply("LED64/2 ERROR PANEL");
    return;
  }
  if (!animationReady) {
    reply("LED64/2 ERROR STORAGE");
    return;
  }
  if (strcmp(command, "LED64/2 TIMING") == 0) {
    reply("LED64/2 TIMING %u %u", kMinFrameMilliseconds, kMaxFrameMilliseconds);
    return;
  }
  if (strcmp(command, "LED64/2 COLOR") == 0) {
    reply("LED64/2 COLOR 24 %u RLE", kPanelColorDepthBits);
    return;
  }
  if (strcmp(command, "LED64/2 PERIOD") == 0) {
    if (playing && lastCycleUs > 0) {
      reply("LED64/2 PERIOD %u %lld", lastCycleRequestedMs, static_cast<long long>(lastCycleUs));
    } else {
      reply("LED64/2 PERIOD WAIT");
    }
    return;
  }

  unsigned int count, requestedBrightness, requestedSwap, bits = 16;
  uint8_t format = kRgb565;
  char extra;
  const int fields =
      sscanf(command, "LED64/2 BEGIN %u %u %u %u %c", &count, &requestedBrightness, &requestedSwap, &bits, &extra);
  if ((fields == 3 || fields == 4) && animationFormat(bits, format) && count >= 2 && count <= kMaxFrames &&
      validBrightness(requestedBrightness) && requestedSwap <= 1) {
    discardDraft();
    draft = animationStorage.open(kAnimationTemp, FILE_WRITE);
    const uint8_t header[] = {'L', 'E', 'D', '2', static_cast<uint8_t>(count),
                              static_cast<uint8_t>(requestedBrightness),
                              static_cast<uint8_t>(requestedSwap), format};
    if (!draft || draft.write(header, sizeof(header)) != sizeof(header)) {
      abortDraft();
      reply("LED64/2 ERROR STORAGE");
      return;
    }
    draftSource = replySource;
    draftFormat = format;
    draftFrames = count;
    writtenFrames = 0;
    draftActivity = millis();
    reply("LED64/2 OPEN");
  } else if (!handleDraftCommand("LED64/2")) {
    reply("LED64/2 ERROR COMMAND");
  }
}

void replyBluetoothState();

void handlePresetCommand() {
  if (strcmp(command, "LED64/4 PING") == 0) {
    if (!panelReady) reply("LED64/4 ERROR PANEL");
    else if (!presetReady) reply("LED64/4 ERROR STORAGE");
    else reply("LED64/4 READY 64 64 %d %d", kPresetCount, activeView);
    return;
  }
  if (strcmp(command, "LED64/4 BLE") == 0) {
    replyBluetoothState();
    return;
  }
  if (!panelReady) {
    reply("LED64/4 ERROR PANEL");
    return;
  }
  if (!presetReady) {
    reply("LED64/4 ERROR STORAGE");
    return;
  }

  int slot = 0;
  unsigned long crc = 0;
  unsigned long offset = 0;
  unsigned int count, requestedBrightness, requestedSwap, bits = 16;
  uint8_t format = kRgb565;
  char name[kMaxNameBytes * 2 + 8];
  char extra;
  int fields = 0;
  if (strcmp(command, "LED64/4 COLOR") == 0) {
    reply("LED64/4 COLOR 24 %u RLE", kPanelColorDepthBits);
  } else if (strcmp(command, "LED64/4 LIST") == 0) {
    int filled = 0;
    for (int index = 1; index <= kPresetCount; ++index) {
      bool animated = false;
      unsigned int frames = 0;
      if (!presetExists(index) || !describePreset(index, animated, frames)) continue;
      uint8_t bytes[kMaxNameBytes];
      encodeHex(bytes, readPresetName(index, bytes), name);
      reply("LED64/4 SLOT %d %s %u %s", index, animated ? "ANIM" : "STILL", frames, name);
      ++filled;
    }
    reply("LED64/4 END %d", filled);
  } else if (sscanf(command, "LED64/4 SHOW %d %c", &slot, &extra) == 1) {
    if (slot != kNormalView && !validSlot(slot)) reply("LED64/4 ERROR SLOT");
    else if (slot != kNormalView && !presetExists(slot)) reply("LED64/4 ERROR EMPTY");
    else if (showView(slot)) reply("LED64/4 SHOWING %d", slot);
    else reply("LED64/4 ERROR STORAGE");
  } else if (strcmp(command, "LED64/4 NEXT") == 0 || strcmp(command, "LED64/4 PREV") == 0) {
    slot = stepPreset(strcmp(command, "LED64/4 NEXT") == 0 ? 1 : -1);
    if (slot == 0) reply("LED64/4 ERROR EMPTY");
    else if (showView(slot)) reply("LED64/4 SHOWING %d", slot);
    else reply("LED64/4 ERROR STORAGE");
  } else if (sscanf(command, "LED64/4 READ %d %lu %c", &slot, &offset, &extra) == 2) {
    if (!validSlot(slot)) reply("LED64/4 ERROR SLOT");
    else if (!presetExists(slot)) reply("LED64/4 ERROR EMPTY");
    else sendPresetBlock(slot, offset);
  } else if (sscanf(command, "LED64/4 DELETE %d %c", &slot, &extra) == 1) {
    if (!validSlot(slot)) {
      reply("LED64/4 ERROR SLOT");
      return;
    }
    char path[16];
    if (activeView == slot) playing.close();
    presetPath(path, slot, "bin");
    if (presetStorage.exists(path)) presetStorage.remove(path);
    writePresetName(slot, nullptr, 0);
    if (activeView == slot) showView(kNormalView);
    reply("LED64/4 DELETED %d", slot);
  } else if (sscanf(command, "LED64/4 NAME %d %100s %c", &slot, name, &extra) == 2) {
    uint8_t bytes[kMaxNameBytes];
    size_t length = 0;
    if (!validSlot(slot)) reply("LED64/4 ERROR SLOT");
    else if (!presetExists(slot)) reply("LED64/4 ERROR EMPTY");
    else if (!decodeHex(name, bytes, sizeof(bytes), length)) reply("LED64/4 ERROR COMMAND");
    else if (!writePresetName(slot, bytes, length)) reply("LED64/4 ERROR STORAGE");
    else reply("LED64/4 NAMED %d", slot);
  } else if (sscanf(command, "LED64/4 STILL %d %8lx %u %u %100s %c", &slot, &crc, &requestedBrightness,
                    &requestedSwap, name, &extra) == 5) {
    if (!validSlot(slot)) {
      reply("LED64/4 ERROR SLOT");
      return;
    }
    abortDraft();
    if (!validBrightness(requestedBrightness) || requestedSwap > 1 ||
        !decodeHex(name, draftName, sizeof(draftName), draftNameLength)) {
      reply("LED64/4 ERROR COMMAND");
      return;
    }
    pendingSlot = slot;
    pendingBrightness = requestedBrightness;
    pendingSwap = requestedSwap;
    beginReception(Reception::presetStill, static_cast<uint32_t>(crc), replySource);
  } else if ((fields = sscanf(command, "LED64/4 BEGIN %d %u %u %u %100s %u %c", &slot, &count,
                               &requestedBrightness, &requestedSwap, name, &bits, &extra)) == 5 ||
             fields == 6) {
    if (!validSlot(slot)) {
      reply("LED64/4 ERROR SLOT");
      return;
    }
    abortDraft();
    if (count < 2 || count > kMaxFrames || !validBrightness(requestedBrightness) || requestedSwap > 1 ||
        !animationFormat(bits, format) || !decodeHex(name, draftName, sizeof(draftName), draftNameLength)) {
      reply("LED64/4 ERROR COMMAND");
      return;
    }
    char temporary[16];
    presetPath(temporary, slot, "tmp");
    draftSlot = slot;
    draft = presetStorage.open(temporary, FILE_WRITE);
    const uint8_t header[] = {'L', 'E', 'D', '2', static_cast<uint8_t>(count),
                              static_cast<uint8_t>(requestedBrightness),
                              static_cast<uint8_t>(requestedSwap), format};
    if (!draft || draft.write(header, sizeof(header)) != sizeof(header)) {
      discardDraft();
      reply("LED64/4 ERROR STORAGE");
      return;
    }
    draftSource = replySource;
    draftFormat = format;
    draftFrames = count;
    writtenFrames = 0;
    draftActivity = millis();
    reply("LED64/4 OPEN");
  } else if (!handleDraftCommand("LED64/4")) {
    reply("LED64/4 ERROR COMMAND");
  }
}

void handleCommand(Source source) {
  replySource = source;
  if (strncmp(command, "LED64/", 6) != 0) return;
  const size_t length = strlen(command);
  const bool ping = length >= 5 && strcmp(command + length - 5, " PING") == 0;
  if (!ping && busyFor(source)) {
    reply("%.7s ERROR BUSY", command);
    return;
  }
  if (strncmp(command, "LED64/3 ", 8) == 0) {
    handleLiveCommand(source);
    return;
  }
  if (liveActive && !ping) {
    reply("LED64/3 ERROR LIVE");
    return;
  }
  if (strncmp(command, "LED64/4 ", 8) == 0) {
    handlePresetCommand();
    return;
  }
  if (strncmp(command, "LED64/2 ", 8) == 0) {
    handleAnimationCommand();
    return;
  }
  if (strcmp(command, "LED64/1 PING") == 0) {
    if (!panelReady) reply("LED64/1 ERROR PANEL");
    else if (!storageReady) reply("LED64/1 ERROR STORAGE");
    else if (hasFrame) {
      reply("LED64/1 READY 64 64 %08lX", static_cast<unsigned long>(activeCRC));
    } else {
      reply("LED64/1 READY 64 64 EMPTY");
    }
    return;
  }

  unsigned long crc = 0;
  unsigned int requestedBrightness = 0;
  unsigned int requestedSwap = 0;
  char extra;
  if (!panelReady || !storageReady ||
      sscanf(command, "LED64/1 FRAME %8lx %u %u %c", &crc, &requestedBrightness, &requestedSwap, &extra) != 3 ||
      !validBrightness(requestedBrightness) || requestedSwap > 1) {
    reply("LED64/1 ERROR COMMAND");
    return;
  }
  abortDraft();
  brightness = requestedBrightness;
  swapGreenBlue = requestedSwap;
  beginReception(Reception::still, static_cast<uint32_t>(crc), source);
}

void finishFrame() {
  receiving = Reception::none;
  if (checksum(frame, sizeof(frame)) != expectedCRC) {
    reply("LED64/1 ERROR CHECKSUM");
  } else if (!saveFrame()) {
    reply("LED64/1 ERROR STORAGE");
  } else {
    playing.close();
    if (animationReady && animationStorage.exists(kAnimationPath) &&
        !animationStorage.remove(kAnimationPath)) {
      restoreSavedDisplay();
      reply("LED64/1 ERROR STORAGE");
      return;
    }
    hasFrame = true;
    activeCRC = expectedCRC;
    rememberView(kNormalView);
    if (showFrame(brightness, swapGreenBlue)) {
      reply("LED64/1 OK %08lX", static_cast<unsigned long>(expectedCRC));
    } else {
      reply("LED64/1 ERROR PANEL");
    }
  }
}

void finishPresetStill() {
  receiving = Reception::none;
  const int slot = pendingSlot;
  char temporary[16];
  char path[16];
  presetPath(temporary, slot, "tmp");
  presetPath(path, slot, "bin");
  if (checksum(frame, sizeof(frame)) != expectedCRC) {
    reply("LED64/4 ERROR CHECKSUM");
    return;
  }
  if (activeView == slot) playing.close();
  if (!writePresetName(slot, draftName, draftNameLength) ||
      !writeStill(presetStorage, temporary, path, pendingBrightness, pendingSwap, expectedCRC)) {
    if (activeView == slot) restoreSavedDisplay();
    reply("LED64/4 ERROR STORAGE");
    return;
  }
  if (activeView == slot) restoreSavedDisplay();
  reply("LED64/4 OK %d %08lX", slot, static_cast<unsigned long>(expectedCRC));
}

void finishAnimationFrame() {
  receiving = Reception::none;
  const char* version = draftVersion();
  if (checksum(frame, draftFrameBytes) != expectedCRC) {
    abortDraft();
    reply("%s ERROR CHECKSUM", version);
    return;
  }
  if (draftFormat == kRgb888Sized && draftFrameBytes < kTrueColorFrameBytes && !validRuns(frame, draftFrameBytes)) {
    abortDraft();
    reply("%s ERROR FRAME", version);
    return;
  }
  const uint8_t record[] = {static_cast<uint8_t>(frameDuration), static_cast<uint8_t>(frameDuration >> 8),
                            static_cast<uint8_t>(draftFrameBytes), static_cast<uint8_t>(draftFrameBytes >> 8)};
  const size_t recordBytes = draftFormat == kRgb888Sized ? 4 : 2;
  if ((draftSlot == 0 && !makeRoomForAnimation(recordBytes + draftFrameBytes)) ||
      draft.write(record, recordBytes) != recordBytes ||
      draft.write(frame, draftFrameBytes) != draftFrameBytes) {
    abortDraft();
    reply("%s ERROR STORAGE", version);
    return;
  }
  draftActivity = millis();
  reply("%s STORED %u", version, ++writtenFrames);
}

void finishLiveFrame() {
  receiving = Reception::none;
  if (checksum(frame, livePacketBytes) != expectedCRC) {
    reply("LED64/3 ERROR CHECKSUM");
    return;
  }
  const uint8_t* pixels = frame;
  if (livePacketBytes != kLiveFrameBytes) {
    // Run-length packets are shorter than a frame, so decode them into the unused tail of the buffer.
    uint8_t* decodedPixels = frame + sizeof(frame) - kLiveFrameBytes;
    size_t decoded = 0;
    for (size_t index = 0; index < livePacketBytes; index += 2) {
      const size_t count = frame[index];
      if (count == 0 || decoded + count > kLiveFrameBytes) {
        reply("LED64/3 ERROR FRAME");
        return;
      }
      memset(decodedPixels + decoded, frame[index + 1], count);
      decoded += count;
    }
    if (decoded != kLiveFrameBytes) {
      reply("LED64/3 ERROR FRAME");
      return;
    }
    pixels = decodedPixels;
  }
  for (int y = 0; y < kHeight; ++y) {
    for (int x = 0; x < kWidth; ++x) {
      const uint8_t value = pixels[y * kWidth + x];
      const uint8_t red = (value >> 5) * 255 / 7;
      const uint8_t green = ((value >> 2) & 7) * 255 / 7;
      const uint8_t blue = (value & 3) * 85;
      matrix->drawPixelRGB888(x, y, red, liveSwap ? blue : green, liveSwap ? green : blue);
    }
  }
  if (!presentPanelBuffer()) {
    stopLive();
    reply("LED64/3 ERROR PANEL");
    return;
  }
  liveActivity = millis();
  reply("LED64/3 SHOWN %08lX", static_cast<unsigned long>(expectedCRC));
}

void receiveByte(Source source, Input& input, uint8_t byte) {
  if (receiving != Reception::none && receivingSource == source) {
    frame[received++] = byte;
    replySource = source;
    if (receiving == Reception::still && received == sizeof(frame)) finishFrame();
    else if (receiving == Reception::presetStill && received == sizeof(frame)) finishPresetStill();
    else if (receiving == Reception::animation && received == draftFrameBytes) finishAnimationFrame();
    else if (receiving == Reception::live && received == livePacketBytes) finishLiveFrame();
  } else if (byte == '\n') {
    if (!input.discard) {
      input.command[input.length] = '\0';
      command = input.command;
      handleCommand(source);
    }
    input.length = 0;
    input.discard = false;
  } else if (byte != '\r' && !input.discard) {
    if (input.length < sizeof(input.command) - 1) input.command[input.length++] = byte;
    else input.discard = true;
  }
}

void pollButtons() {
  for (Button& button : buttons) {
    const bool down = digitalRead(button.pin) == LOW;
    if (down != button.reading) {
      button.reading = down;
      button.changedAt = millis();
    } else if (down != button.stable && millis() - button.changedAt >= kDebounceMs) {
      button.stable = down;
      if (!down || receiving != Reception::none || liveActive || !panelReady) continue;
      const int slot = stepPreset(button.direction);
      if (slot != 0) showView(slot);
    }
  }
}

class ServerEvents : public NimBLEServerCallbacks {
  void onConnect(NimBLEServer*, NimBLEConnInfo& connection) override {
    bleConnection = connection.getConnHandle();
    bleActivity = millis();
    bleConnected = true;
  }

  void onDisconnect(NimBLEServer*, NimBLEConnInfo&, int reason) override {
    bleDisconnectReason = reason;
    bleConnected = false;
    bleDisconnected = true;
  }
};

class ReceiveEvents : public NimBLECharacteristicCallbacks {
  void onWrite(NimBLECharacteristic* characteristic, NimBLEConnInfo&) override {
    const NimBLEAttValue& value = characteristic->getValue();
    bleActivity = millis();
    // Waiting here holds back the Bluetooth stack, which in turn slows the sender down.
    if (value.length() > 0) xStreamBufferSend(bleReceived, value.data(), value.length(), kBleWriteWait);
  }
};

void startBluetooth() {
  bleReceived = xStreamBufferCreate(kBleBufferBytes, 1);
  if (bleReceived == nullptr) return;
  const uint64_t chip = ESP.getEfuseMac();
  char name[16];
  snprintf(name, sizeof(name), "LED64-%02X%02X", static_cast<unsigned int>((chip >> 32) & 0xFF),
           static_cast<unsigned int>((chip >> 40) & 0xFF));
  NimBLEDevice::init(name);
  NimBLEDevice::setMTU(517);
  bleServer = NimBLEDevice::createServer();
  bleServer->setCallbacks(new ServerEvents());
  bleServer->advertiseOnDisconnect(true);
  NimBLEService* service = bleServer->createService(kServiceUUID);
  bleTransmit = service->createCharacteristic(kTransmitUUID, NIMBLE_PROPERTY::NOTIFY);
  NimBLECharacteristic* receive =
      service->createCharacteristic(kReceiveUUID, NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::WRITE_NR);
  receive->setCallbacks(new ReceiveEvents());
  NimBLEAdvertising* advertising = NimBLEDevice::getAdvertising();
  advertising->setName(name);
  advertising->addServiceUUID(kServiceUUID);
  advertising->enableScanResponse(true);
  advertising->start();
}

bool bleTransferActive() {
  return (receiving != Reception::none && receivingSource == Source::ble) ||
         (draft && draftSource == Source::ble) || (liveActive && liveSource == Source::ble);
}

// Restarts advertising that stopped while nothing is connected, and closes an idle connection.
void maintainBluetooth() {
  if (bleServer == nullptr || millis() - bleChecked < kBleCheckMs) return;
  bleChecked = millis();
  NimBLEAdvertising* advertising = NimBLEDevice::getAdvertising();
  if (bleServer->getConnectedCount() == 0) {
    if (bleConnected) {
      bleConnected = false;
      bleDisconnected = true;
    }
    if (!advertising->isAdvertising() && advertising->start()) ++bleAdvertisingRestarts;
  } else if (millis() - bleActivity > kBleIdleMs && !bleTransferActive()) {
    bleActivity = millis();
    ++bleIdleDisconnects;
    bleServer->disconnect(bleConnection);
  }
}

// Reports the Bluetooth state, so a board that cannot be found can be checked over USB.
void replyBluetoothState() {
  if (bleServer == nullptr) {
    reply("LED64/4 BLE OFF");
    return;
  }
  const unsigned int connections = bleServer->getConnectedCount();
  reply("LED64/4 BLE %u %d %lu %u %u %d", connections, NimBLEDevice::getAdvertising()->isAdvertising() ? 1 : 0,
        connections ? (millis() - bleActivity) / 1000 : 0, bleAdvertisingRestarts, bleIdleDisconnects,
        bleDisconnectReason);
}

void loadSettings() {
  settingsReady = settings.begin("led64", false);
  if (!settingsReady) return;
  activeView = settings.getUChar("view", kNormalView);
  if (activeView != kNormalView && !validSlot(activeView)) activeView = kNormalView;
}
}

void setup() {
  // Only BLE is used, so give the Classic Bluetooth controller memory back to the heap.
  esp_bt_controller_mem_release(ESP_BT_MODE_CLASSIC_BT);
  Serial.setRxBufferSize(2048);
  Serial.begin(115200);
  pinMode(kNextButtonPin, INPUT);
  pinMode(kPreviousButtonPin, INPUT_PULLUP);

  // MicroFan ESP32-LEDPRO HUB75E pinout for a 64 × 64, 1/32-scan panel.
  HUB75_I2S_CFG config(kWidth, kHeight, 1);
  config.gpio.e = 32;
  config.double_buff = true;
  config.driver = HUB75_I2S_CFG::FM6124;
  config.setPixelColorDepthBits(kPanelColorDepthBits);
  matrix = new MatrixPanel_I2S_DMA(config);
  panelReady = matrix->begin() && waitForPanelScan(0);

  // These dedicated partitions hold the displays across power cycles.
  storageReady = LittleFS.begin(true, "/littlefs", 4, "led64");
  animationReady = animationStorage.begin(true, "/animation", 4, "ledanim");
  presetReady = presetStorage.begin(true, "/presets", 4, "presets");
  loadSettings();
  hasFrame = storageReady && readFrame();
  if (panelReady) restoreSavedDisplay();
  startBluetooth();
}

void loop() {
  const unsigned long receptionLimit = receivingSource == Source::ble ? 20000 : 3000;
  if (receiving != Reception::none && millis() - receptionStarted > receptionLimit) {
    replySource = receivingSource;
    if (receiving == Reception::animation) {
      const char* version = draftVersion();
      abortDraft();
      reply("%s ERROR TIMEOUT", version);
    } else if (receiving == Reception::live) {
      stopLive();
      reply("LED64/3 ERROR TIMEOUT");
    } else if (receiving == Reception::presetStill) {
      reply("LED64/4 ERROR TIMEOUT");
    } else {
      reply("LED64/1 ERROR TIMEOUT");
    }
    receiving = Reception::none;
  }
  if (liveActive && millis() - liveActivity > 3500) stopLive();
  const unsigned long draftLimit = draftSource == Source::ble ? 30000 : 10000;
  if (draft && millis() - draftActivity > draftLimit) abortDraft();

  while (Serial.available() > 0) receiveByte(Source::usb, usbInput, Serial.read());
  if (bleReceived != nullptr) {
    uint8_t bytes[256];
    size_t count;
    while ((count = xStreamBufferReceive(bleReceived, bytes, sizeof(bytes), 0)) > 0) {
      for (size_t index = 0; index < count; ++index) receiveByte(Source::ble, bleInput, bytes[index]);
    }
  }
  if (bleDisconnected) {
    // Drop a half-received command or transfer from the lost connection.
    bleDisconnected = false;
    bleInput.length = 0;
    bleInput.discard = false;
    if (receiving != Reception::none && receivingSource == Source::ble) receiving = Reception::none;
    if (draft && draftSource == Source::ble) abortDraft();
    if (liveActive && liveSource == Source::ble) stopLive();
    if (bleReceived != nullptr) xStreamBufferReset(bleReceived);
  }
  maintainBluetooth();
  pollButtons();
  if (playing && preparedFrameMilliseconds == 0 && !prepareNextFrame()) playing.close();
  if (playing && esp_timer_get_time() >= nextFrameTimeUs && !showPreparedFrame(nextFrameTimeUs)) playing.close();
  delay(1);
}
