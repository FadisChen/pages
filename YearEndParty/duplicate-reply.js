// Gemini Live 偶爾會把同一段回覆講兩次。這裡只比對逐字稿的字面，換句話說的重複不處理。
// 原則：不確定就放行。寧可漏抓重複，也不能刪掉沒播過的主持詞。
const MIN_CHARS = 12; // 去掉標點後，短於此長度的回覆不判定為重複
const HEAD_CHARS = 3; // 同一回合內，開頭幾個字再次出現時開始懷疑
const MIN_COVERAGE = 0.8; // 第二段至少要講到第一段的八成，避免誤刪結尾重提開頭的內容
const CHARS_PER_ERROR = 12; // 多講一個回合時，每 12 個字容許逐字稿差一個字
const REPEAT_WINDOW_MS = 1500; // 上一段播完超過這個時間才開口的不處理
const PCM_BYTES_PER_MS = 48; // 24 kHz、16-bit、單聲道
const MAX_WAIT_FOR_TEXT_MS = 1500; // 有語音但一直沒有逐字稿時，不再暫扣

// 回傳去標點的文字，以及每個字在原文中的位置。
function normalize(raw) {
  let text = "";
  const offsets = [];
  let offset = 0;
  for (const character of raw) {
    if (/[\p{L}\p{N}]/u.test(character)) {
      const value = character.toLowerCase();
      text += value;
      for (let index = 0; index < value.length; index += 1) offsets.push(offset);
    }
    offset += character.length;
  }
  return { text, offsets };
}

// candidate 是否從 reference 的開頭逐字重複；reference 視為可循環，才能處理講了三次的情況。
function repeatsFromStart(candidate, reference, allowed = 0) {
  if (!candidate) return true;
  if (!reference) return false;
  const target = reference.repeat(Math.ceil(candidate.length / reference.length) + 1);
  if (target.startsWith(candidate)) return true;
  if (!allowed) return false;
  // 只算對角線附近的編輯距離。
  const width = allowed * 2 + 1;
  let previous = Array.from({ length: width }, (_, index) => (index < allowed ? Infinity : index - allowed));
  for (let row = 1; row <= candidate.length; row += 1) {
    const current = new Array(width).fill(Infinity);
    for (let index = 0; index < width; index += 1) {
      const column = row + index - allowed;
      if (column < 0) continue;
      let best = column === 0 ? row : previous[index] + (candidate[row - 1] === target[column - 1] ? 0 : 1);
      if (index + 1 < width) best = Math.min(best, previous[index + 1] + 1);
      if (index > 0) best = Math.min(best, current[index - 1] + 1);
      current[index] = best;
    }
    if (Math.min(...current) > allowed) return false;
    previous = current;
  }
  return true;
}

function isDuplicate(match) {
  return Boolean(match)
    && match.repeated.length >= MIN_CHARS
    && match.repeated.length >= match.reference.length * MIN_COVERAGE;
}

class DuplicateReplyGuard {
  // onHold：剛暫扣了一段語音；onReport：一段重複已確認（removed 為 false 表示來不及攔下）。
  constructor({ onHold, onReport, now = Date.now } = {}) {
    this.onHold = onHold;
    this.onReport = onReport;
    this.now = now;
    this.reset();
  }

  // 收音、喊停、被打斷、斷線：丟掉暫扣的語音，之前講過的也不再比對。
  reset() {
    this.previous = ""; // 上一段「完整播出」的回覆；空字串代表沒有可比對的內容
    this.playbackEndsAt = 0; // 估計已放行的語音何時播完
    this.startTurn();
  }

  startTurn() {
    this.text = "";
    this.hasOutput = false;
    this.skipCompare = false; // 這一回合不可作為下一回合的比對依據
    this.closeToPrevious = false; // 是否緊接著上一段開口
    this.held = [];
    this.heldSince = 0;
    this.gaveUp = false;
  }

  // 送出要求開口的文字後，下一段回覆即使相同也是工作人員要的。
  noteUserInput() {
    this.previous = "";
    if (this.hasOutput) this.skipCompare = true;
  }

  // 傳入一則伺服器訊息，回傳現在應該處理的訊息；疑似重複的語音與字幕會先留著。
  // muted：這則訊息的語音不會播出，觀眾沒聽到，所以不能拿來判定之後的內容是重複。
  process(message, { muted = false } = {}) {
    if (muted && !message.serverContent?.interrupted) return this.passMuted(message);
    const output = this.filter(message);
    for (const item of output) {
      for (const part of item.serverContent?.modelTurn?.parts || []) {
        const duration = ((part.inlineData?.data?.length || 0) * 0.75) / PCM_BYTES_PER_MS;
        if (duration) this.playbackEndsAt = Math.max(this.now(), this.playbackEndsAt) + duration;
      }
    }
    return output;
  }

  passMuted(message) {
    const content = message.serverContent;
    if (content?.modelTurn?.parts?.length || content?.outputTranscription?.text) {
      this.reset();
      this.hasOutput = true;
      this.skipCompare = true;
    }
    if (isComplete(message)) this.finishTurn(null, false);
    return [message];
  }

  filter(message) {
    const content = message.serverContent;
    if (message.setupComplete || content?.interrupted) {
      this.reset();
      return [message];
    }
    const complete = isComplete(message);
    if (!content && !complete) return [message];
    if (content?.inputTranscription?.text?.trim()) this.previous = "";

    const chunk = content?.outputTranscription?.text || "";
    const before = this.text.length;
    const normalized = normalize(chunk);
    this.text += normalized.text;
    const hasOutput = Boolean(chunk || content?.modelTurn?.parts?.length);
    if (hasOutput && !this.hasOutput) {
      this.hasOutput = true;
      this.closeToPrevious = this.now() <= this.playbackEndsAt + REPEAT_WINDOW_MS;
    }

    const match = this.findRepeat();
    if (!this.text && this.held.length && this.now() - this.heldSince > MAX_WAIT_FOR_TEXT_MS) this.gaveUp = true;
    // 內容都到了卻還不夠像重複，就別等可能晚很多的 turnComplete，免得句尾出現空檔。
    if (content?.generationComplete && match && !isDuplicate(match)) this.gaveUp = true;

    if (!match || this.gaveUp || (!hasOutput && !this.held.length)) {
      const output = [...this.release(), message];
      if (complete) this.finishTurn(match, false);
      return output;
    }

    const output = [];
    const { modelTurn, outputTranscription, ...rest } = content || {};
    if (hasOutput) {
      let heldText = chunk;
      // 這一塊前半仍屬於第一段回覆，照常顯示。
      if (match.start > before) {
        const split = normalized.offsets[match.start - before];
        heldText = chunk.slice(split);
        if (split) output.push({ serverContent: { outputTranscription: { text: chunk.slice(0, split) } } });
      }
      if (!this.held.length) this.heldSince = this.now();
      this.held.push({ serverContent: {
        ...(modelTurn && { modelTurn }),
        ...(heldText && { outputTranscription: { ...outputTranscription, text: heldText } }),
      } });
      if (modelTurn?.parts?.some((part) => part.inlineData?.data)) this.onHold?.();
    }
    if (complete) {
      const removed = isDuplicate(match);
      if (!removed) output.push(...this.release());
      this.finishTurn(match, removed);
    }
    const { serverContent, ...others } = message;
    if (Object.keys(rest).length || Object.keys(others).length) output.push({ ...others, ...(content && { serverContent: rest }) });
    return output;
  }

  release() {
    return this.held.splice(0);
  }

  // 目前講到的內容是否正在重複：先比對上一回合，再比對這一回合自己的開頭。
  findRepeat() {
    if (this.closeToPrevious && this.previous.length >= MIN_CHARS
      && repeatsFromStart(this.text, this.previous, Math.floor(this.text.length / CHARS_PER_ERROR))) {
      return { kind: "turn", start: 0, repeated: this.text, reference: this.previous };
    }
    const head = this.text.slice(0, HEAD_CHARS);
    if (head.length < HEAD_CHARS) return null;
    // 同一回合內必須一字不差：連續唸得獎名單時，常只差名字裡的一個字。
    for (let start = this.text.indexOf(head, MIN_CHARS); start !== -1; start = this.text.indexOf(head, start + 1)) {
      const reference = this.text.slice(0, start);
      const repeated = this.text.slice(start);
      if (!repeatsFromStart(repeated, reference)) continue;
      // 講到第三遍多半是刻意的（例如帶大家喊口號），整段保留。
      return repeated.length > reference.length ? null : { kind: "within-turn", start, repeated, reference };
    }
    return null;
  }

  finishTurn(match, removed) {
    if (!this.hasOutput) return; // 只有工具呼叫的回合：保留先前的紀錄繼續等
    const duplicate = isDuplicate(match);
    if (duplicate) this.onReport?.({ kind: match.kind, removed, chars: match.repeated.length });
    this.previous = this.skipCompare ? "" : duplicate ? match.reference : this.text;
    this.startTurn();
  }
}

// interactionStatus 為 IDLE 也代表伺服器已講完，不一定同時附上 turnComplete。
function isComplete(message) {
  const content = message.serverContent;
  return Boolean(content?.turnComplete) || (content?.interactionStatus || message.interactionStatus) === "IDLE";
}

export { DuplicateReplyGuard, repeatsFromStart };
