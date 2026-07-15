'use strict';
const { app, BrowserWindow, ipcMain, Menu } = require('electron');
const { Worker } = require('worker_threads');
const path = require('path');
const fs   = require('fs');

// ── Paths ──────────────────────────────────────────────────────────────────
const DATA_DIR   = path.join(__dirname, '..', 'data');
const PROBS_FILE = path.join(DATA_DIR, 'problems.json');
const SUBS_FILE  = path.join(DATA_DIR, 'submissions.json');

const MODEL_CANDIDATES = [
  path.join(__dirname, '..', 'models', 'ggml-small.bin'),
  path.join(__dirname, '..', 'models', 'ggml-base.bin'),
  path.join(__dirname, '..', 'models', 'ggml-base.en.bin'),
];

function findModel() {
  for (const p of MODEL_CANDIDATES) if (fs.existsSync(p)) return p;
  return null;
}

// ── Whisper worker ─────────────────────────────────────────────────────────
// Running initWhisper in the main thread blocks the event loop for 10-30s,
// which makes Electron show "Not Responding". Moving it to a Worker thread
// keeps the UI alive while the 466MB model loads in the background.

let whisperWorker  = null;
let whisperReady   = false;
let whisperError   = null;
let pendingJobs    = new Map(); // id → { resolve, reject }
let jobCounter     = 0;
let readyCallbacks = [];

function getJobId() { return ++jobCounter; }

function startWhisperWorker(modelPath) {
  whisperWorker = new Worker(path.join(__dirname, 'whisper-worker.js'), {
    workerData: { modelPath }
  });

  whisperWorker.on('message', (msg) => {
    if (msg.type === 'status') {
      console.log('[EG] Worker:', msg.msg);

    } else if (msg.type === 'ready') {
      whisperReady = true;
      console.log('[EG] ✓ Whisper model loaded in worker thread');
      readyCallbacks.forEach(cb => cb());
      readyCallbacks = [];

    } else if (msg.type === 'error') {
      whisperError = msg.msg;
      console.error('[EG] Worker error:', msg.msg);
      readyCallbacks.forEach(cb => cb(new Error(msg.msg)));
      readyCallbacks = [];

    } else if (msg.type === 'partial') {
      // Partial transcript from onNewSegments — forward to renderer immediately
      if (mainWin) {
        mainWin.webContents.send('transcript:line', {
          sid: msg.id.split(':')[0],
          text: msg.text,
          partial: true,
          timestamp: new Date().toLocaleTimeString()
        });
      }

    } else if (msg.type === 'result') {
      const job = pendingJobs.get(msg.id);
      if (job) {
        pendingJobs.delete(msg.id);
        if (msg.ok) job.resolve({ ok: true, text: msg.text });
        else         job.reject(new Error(msg.error || 'transcription failed'));
      }
    }
  });

  whisperWorker.on('error', (e) => {
    console.error('[EG] Worker crashed:', e.message);
    whisperError = e.message;
  });

  whisperWorker.on('exit', (code) => {
    if (code !== 0) console.error('[EG] Worker exited with code', code);
  });
}

function transcribeInWorker(sid, chunkId, buffer) {
  return new Promise((resolve, reject) => {
    const id = `${sid}:${chunkId}`;
    pendingJobs.set(id, { resolve, reject });
    // Transfer the ArrayBuffer to the worker — zero-copy, no IPC overhead
    whisperWorker.postMessage({ type: 'transcribe', id, buffer }, [buffer]);
  });
}

function waitForWorkerReady() {
  return new Promise((resolve, reject) => {
    if (whisperReady) { resolve(); return; }
    if (whisperError) { reject(new Error(whisperError)); return; }
    readyCallbacks.push((err) => err ? reject(err) : resolve());
  });
}

// ── Data ───────────────────────────────────────────────────────────────────
function ensureData() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(PROBS_FILE)) {
    fs.writeFileSync(PROBS_FILE, JSON.stringify([
      {
        id: 'p1', title: 'Two Sum', difficulty: 'Easy',
        statement: 'Given an array of integers nums and an integer target, return indices of the two numbers that add up to target.\n\nExample:\nInput: nums = [2,7,11,15], target = 9\nOutput: [0,1]',
        starterCode: '#include <bits/stdc++.h>\nusing namespace std;\n\nvector<int> twoSum(vector<int>& nums, int target) {\n    // your code here\n    return {};\n}\n\nint main() {\n    int n; cin >> n;\n    vector<int> nums(n);\n    for (auto &x : nums) cin >> x;\n    int target; cin >> target;\n    auto res = twoSum(nums, target);\n    for (int x : res) cout << x << " ";\n    return 0;\n}',
        timeLimitMinutes: 30
      },
      {
        id: 'p2', title: 'Reverse a Linked List', difficulty: 'Medium',
        statement: 'Given the head of a singly linked list, reverse it and return the new head.\n\nExample:\nInput: 1->2->3->4->5\nOutput: 5->4->3->2->1',
        starterCode: '#include <bits/stdc++.h>\nusing namespace std;\n\nstruct ListNode {\n    int val; ListNode* next;\n    ListNode(int x): val(x), next(nullptr){}\n};\n\nListNode* reverseList(ListNode* head) {\n    // your code here\n    return head;\n}\n\nint main() { return 0; }',
        timeLimitMinutes: 40
      },
      {
        id: 'p3', title: 'Valid Parentheses', difficulty: 'Easy',
        statement: "Given a string s containing only '(', ')', '{', '}', '[' and ']', determine if it is valid.\n\nExample:\nInput: \"()[]{}\"\nOutput: true\nInput: \"(]\"\nOutput: false",
        starterCode: '#include <bits/stdc++.h>\nusing namespace std;\n\nbool isValid(string s) {\n    // your code here\n    return false;\n}\n\nint main() {\n    string s; cin >> s;\n    cout << (isValid(s) ? "true" : "false") << endl;\n    return 0;\n}',
        timeLimitMinutes: 25
      }
    ], null, 2));
  }
  if (!fs.existsSync(SUBS_FILE)) fs.writeFileSync(SUBS_FILE, '[]');
}

function readJSON(f)    { try { return JSON.parse(fs.readFileSync(f,'utf-8')); } catch { return []; } }
function writeJSON(f,d) { fs.writeFileSync(f, JSON.stringify(d, null, 2)); }

// ── Window ─────────────────────────────────────────────────────────────────
let mainWin = null;

function createWindow() {
  mainWin = new BrowserWindow({
    width: 1200, height: 780, minWidth: 960, minHeight: 640,
    backgroundColor: '#0f1115',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    }
  });
  mainWin.webContents.openDevTools(); // Open DevTools automatically to help inspect frontend errors
  Menu.setApplicationMenu(null);
  mainWin.loadFile(path.join(__dirname, 'renderer', 'login.html'));
}

app.whenReady().then(() => {
  ensureData();
  createWindow();

  // Start loading model in background worker immediately.
  // By the time a student clicks "Start test", it'll be ready.
  const modelPath = findModel();
  if (modelPath) {
    const sizeMB = fs.statSync(modelPath).size / 1024 / 1024;
    console.log(`[EG] Found model: ${modelPath} (${sizeMB.toFixed(0)} MB)`);
    startWhisperWorker(modelPath);
  } else {
    whisperError = 'No model file found in models/ folder.';
    console.error('[EG]', whisperError);
  }
});

app.on('window-all-closed', () => {
  if (whisperWorker) whisperWorker.terminate();
  if (process.platform !== 'darwin') app.quit();
});

// ── IPC: Navigation ────────────────────────────────────────────────────────
ipcMain.handle('nav', (_, page) =>
  mainWin && mainWin.loadFile(path.join(__dirname, 'renderer', page)));

// ── IPC: Data ──────────────────────────────────────────────────────────────
ipcMain.handle('data:problems',    ()  => readJSON(PROBS_FILE));
ipcMain.handle('data:submissions', ()  => readJSON(SUBS_FILE));
ipcMain.handle('data:addProblem',  (_, p) => {
  const list = readJSON(PROBS_FILE);
  p.id = 'p' + Date.now(); list.push(p); writeJSON(PROBS_FILE, list); return list;
});
ipcMain.handle('data:addSubmission', (_, s) => {
  const list = readJSON(SUBS_FILE);
  s.id = 'sub' + Date.now(); s.submittedAt = new Date().toISOString();
  list.push(s); writeJSON(SUBS_FILE, list); return s;
});

// ── IPC: Kiosk ─────────────────────────────────────────────────────────────
ipcMain.handle('kiosk:enter', () => {
  if (!mainWin) return;
  mainWin.setFullScreen(true);
  mainWin.setAlwaysOnTop(true, 'screen-saver');
  mainWin.setClosable(false);
});
ipcMain.handle('kiosk:exit', () => {
  if (!mainWin) return;
  mainWin.setAlwaysOnTop(false);
  mainWin.setFullScreen(false);
  mainWin.setClosable(true);
});
ipcMain.handle('kiosk:focus', () => {
  if (mainWin && !mainWin.isFocused()) { mainWin.show(); mainWin.focus(); }
});

// ── IPC: Speech model check ────────────────────────────────────────────────
ipcMain.handle('speech:checkModel', () => ({
  exists:  !!findModel(),
  ready:   whisperReady,
  error:   whisperError,
  path:    findModel()
}));

// ── IPC: Speech sessions ───────────────────────────────────────────────────
const TARGET_SR       = 16000;
const SEGMENT_SECS    = 8;              // run whisper every 8 seconds of speech
const SEGMENT_SAMPLES = TARGET_SR * SEGMENT_SECS; // 128000 samples

const sessions = new Map();

ipcMain.handle('speech:startSession', (_, sid) => {
  sessions.set(sid, {
    allPCM:          Buffer.alloc(0),
    pendingPCM:      Buffer.alloc(0),
    transcriptLines: [],
    chunkIndex:      0,
    running:         true,
  });
  console.log(`[EG] Session started: ${sid}`);
  return { ok: true };
});

ipcMain.handle('speech:chunk', async (_, sid, rawBuffer) => {
  const sess = sessions.get(sid);
  if (!sess || !sess.running) return { ok: false };
  
  const chunk = Buffer.from(rawBuffer);
  sess.allPCM     = Buffer.concat([sess.allPCM,     chunk]);
  sess.pendingPCM = Buffer.concat([sess.pendingPCM, chunk]);

  console.log(`[EG] Received chunk: ${rawBuffer.byteLength} bytes. Total audio: ${(sess.allPCM.length/2/TARGET_SR).toFixed(1)}s (ready=${whisperReady})`);

  if (!whisperReady)          return { ok: false, error: 'model loading, please wait' };

  const pendingSamples = sess.pendingPCM.length / 2;
  if (pendingSamples < SEGMENT_SAMPLES) return { ok: true, buffering: true };

  // Run whisper on all audio so far (more context = better accuracy)
  const audioBuffer = sess.allPCM;
  sess.pendingPCM = Buffer.alloc(0);
  sess.chunkIndex++;

  console.log(`[EG] Transcribing ${(audioBuffer.length/2/TARGET_SR).toFixed(1)}s of audio`);

  const ab = audioBuffer.buffer.slice(
    audioBuffer.byteOffset,
    audioBuffer.byteOffset + audioBuffer.byteLength
  );

  try {
    const result = await transcribeInWorker(sid, sess.chunkIndex, ab);
    const text = result.text || '';
    console.log(`[EG] Transcript: "${text.slice(-100)}"`);
    if (text) {
      sess.transcriptLines = [{ time: new Date().toLocaleTimeString(), text }];
      if (mainWin) {
        mainWin.webContents.send('transcript:line', {
          sid, text, partial: false,
          timestamp: new Date().toLocaleTimeString()
        });
      }
    }
    return { ok: true };
  } catch (e) {
    console.error('[EG] Chunk transcription failed:', e.message);
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('speech:endSession', async (_, sid) => {
  const sess = sessions.get(sid);
  if (!sess) return { ok: false, transcript: [] };
  sess.running = false;

  // If there's pending audio that hasn't been transcribed yet
  // (student submitted before 4s threshold was hit), transcribe it now.
  // This is fast because it's only a few seconds of audio.
  const pendingSamples = sess.pendingPCM.length / 2;
  if (whisperReady && pendingSamples > TARGET_SR * 0.5) {
    // At least 0.5s of unprocessed audio — worth transcribing
    const audioBuffer = sess.allPCM.length > 0 ? sess.allPCM : sess.pendingPCM;
    try {
      const ab = audioBuffer.buffer.slice(
        audioBuffer.byteOffset,
        audioBuffer.byteOffset + audioBuffer.byteLength
      );
      sess.chunkIndex++;
      console.log(`[EG] Final transcription of ${(audioBuffer.length/2/TARGET_SR).toFixed(1)}s pending audio`);
      const result = await transcribeInWorker(sid, sess.chunkIndex, ab);
      if (result.text) {
        sess.transcriptLines = [{ time: new Date().toLocaleTimeString(), text: result.text }];
        console.log('[EG] Final transcript:', result.text);
      }
    } catch(e) {
      console.error('[EG] Final transcription failed:', e.message);
    }
  }

  const finalTranscript = sess.transcriptLines;
  console.log(`[EG] Session ended. Lines: ${finalTranscript.length}`);
  sessions.delete(sid);
  return { ok: true, transcript: finalTranscript, modelReady: whisperReady };
});
