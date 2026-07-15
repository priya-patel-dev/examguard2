const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  // Navigation
  goto: (page) => ipcRenderer.invoke('nav', page),

  // Data
  getProblems:    ()  => ipcRenderer.invoke('data:problems'),
  addProblem:     (p) => ipcRenderer.invoke('data:addProblem', p),
  getSubmissions: ()  => ipcRenderer.invoke('data:submissions'),
  addSubmission:  (s) => ipcRenderer.invoke('data:addSubmission', s),

  // Kiosk
  kioskEnter: () => ipcRenderer.invoke('kiosk:enter'),
  kioskExit:  () => ipcRenderer.invoke('kiosk:exit'),
  kioskFocus: () => ipcRenderer.invoke('kiosk:focus'),

  // Speech — renderer sends raw PCM buffers, main process transcribes
  checkModel:      ()    => ipcRenderer.invoke('speech:checkModel'),
  startSession:    (sid) => ipcRenderer.invoke('speech:startSession', sid),
  sendAudioChunk:  (sid, buf) => ipcRenderer.invoke('speech:chunk', sid, buf),
  endSession:      (sid) => ipcRenderer.invoke('speech:endSession', sid),

  // Main process pushes partial transcript lines back to renderer
  onTranscriptLine: (cb) => ipcRenderer.on('transcript:line', (_, data) => cb(data)),
  offTranscriptLine: ()  => ipcRenderer.removeAllListeners('transcript:line'),
});
