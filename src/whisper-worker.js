'use strict';
// This file runs in a Node.js Worker thread — completely separate from the
// main process event loop. All the heavy CPU work (model loading + transcription)
// happens here so Electron's UI never freezes and never shows "Not Responding".

const { parentPort, workerData } = require('worker_threads');

let whisperCtx = null;

async function init() {
  const { modelPath } = workerData;
  try {
    parentPort.postMessage({ type: 'status', msg: 'loading model…' });
    const { initWhisper } = require('@fugood/whisper.node');
    whisperCtx = await initWhisper({ filePath: modelPath, useGpu: false });
    parentPort.postMessage({ type: 'ready' });
  } catch (e) {
    parentPort.postMessage({ type: 'error', msg: e.message });
  }
}

let currentJob = null;

// Listen for transcription jobs from the main thread
parentPort.on('message', async (msg) => {
  if (msg.type === 'transcribe') {
    if (!whisperCtx) {
      parentPort.postMessage({ type: 'result', id: msg.id, ok: false, error: 'model not ready' });
      return;
    }

    // Cancel previous job if it's still running to free up CPU
    if (currentJob) {
      try {
        await currentJob.stop();
        console.log(`[Worker] Aborted previous transcription job`);
      } catch (e) {
        // ignore errors from already completed/stopping jobs
      }
      currentJob = null;
    }

    let job = null;
    try {
      let latestPartial = '';
      
      job = whisperCtx.transcribeData(msg.buffer, {
        language: undefined,      // auto-detect Hindi, Gujarati, English
        temperature: 0.0,
        beamSize: 5,
        bestOf: 5,
        noSpeechThreshold: 0.6,
        printSpecial: false,
        maxThreads: 1,            // Limit CPU threads to 1 to prevent system freeze/hang
        onNewSegments: (res) => {
          const text = res.result ? res.result.trim() : '';
          console.log(`[Worker] Partial segment: "${text}"`);
          if (text && text !== latestPartial) {
            latestPartial = text;
            // Push partial result back immediately for live display
            parentPort.postMessage({ type: 'partial', id: msg.id, text });
          }
        }
      });

      currentJob = job;
      const result = await job.promise;
      
      // If another job started while we were waiting, discard this result
      if (currentJob !== job) {
        return;
      }

      const rawText = (result && result.result) ? result.result.trim() : '';
      console.log(`[Worker] Raw Whisper output: "${rawText}" (lang: ${result ? result.language : 'unknown'}, aborted: ${result ? result.isAborted : false})`);
      
      let text = rawText
        .replace(/\[BLANK_AUDIO\]/gi, '').replace(/\(silence\)/gi, '')
        .replace(/\[Music\]/gi, '').replace(/Thank you\./gi, '')
        .replace(/\*\*[^*]+\*\*/g, '').trim();
      parentPort.postMessage({ type: 'result', id: msg.id, ok: true, text });
    } catch (e) {
      console.error(`[Worker] Transcription error:`, e.message);
      parentPort.postMessage({ type: 'result', id: msg.id, ok: false, error: e.message });
    } finally {
      if (currentJob === job) {
        currentJob = null;
      }
    }
  }
});

init();
