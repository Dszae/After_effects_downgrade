/**
 * After Effects AEP & FFX Universal Downgrader - Web Engine
 * Supports .aep (After Effects Project), .ffx (Preset), .aet (Template), and .aepx (XML)
 */

// Version definitions and mapping
const VERSION_INFO = {
  2026: { major: 26, byte: 0x61, label: 'AE 2026 (v26.x)' },
  2025: { major: 25, byte: 0x60, label: 'AE 2025 (v25.x)' },
  2024: { major: 24, byte: 0x5F, label: 'AE 2024 (v24.x) - Recommended' },
  2023: { major: 23, byte: 0x5E, label: 'AE 2023 (v23.x)' },
  2022: { major: 22, byte: 0x5D, label: 'AE 2022 (v22.x)' },
  2021: { major: 18, byte: 0x5C, label: 'AE 2021 (v18.x)' },
  2020: { major: 17, byte: 0x5B, label: 'AE 2020 (v17.x)' },
  2019: { major: 16, byte: 0x5A, label: 'AE CC 2019 (v16.x)' },
  2018: { major: 15, byte: 0x59, label: 'AE CC 2018 (v15.x)' }
};

// Queue state
const fileQueue = [];
let isProcessingAll = false;
let soundEnabled = false; // off: unexpected beeps are annoying, and there is no toggle

// Sound generator using Web Audio API (subtle, non-intrusive)
const audioCtx = (window.AudioContext || window.webkitAudioContext) ? new (window.AudioContext || window.webkitAudioContext)() : null;

function playAudio(type = 'click') {
  if (!soundEnabled || !audioCtx) return;
  try {
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    const now = audioCtx.currentTime;

    if (type === 'click') {
      osc.type = 'sine';
      osc.frequency.setValueAtTime(440, now);
      osc.frequency.exponentialRampToValueAtTime(220, now + 0.03);
      gain.gain.setValueAtTime(0.04, now);
      gain.gain.linearRampToValueAtTime(0.001, now + 0.03);
      osc.start(now);
      osc.stop(now + 0.03);
    } else if (type === 'success') {
      osc.type = 'sine';
      osc.frequency.setValueAtTime(523.25, now);
      osc.frequency.setValueAtTime(659.25, now + 0.06);
      gain.gain.setValueAtTime(0.05, now);
      gain.gain.linearRampToValueAtTime(0.001, now + 0.14);
      osc.start(now);
      osc.stop(now + 0.14);
    }
  } catch (e) {
    console.debug('Audio playback skipped:', e);
  }
}

// Bitfield decoder for After Effects AEP Build bytes (bytes 36..40)
function decodeAEBuildBytes(currBuffer4Bytes) {
  if (!currBuffer4Bytes || currBuffer4Bytes.length < 4) return null;
  const hex = Array.from(currBuffer4Bytes).map(b => b.toString(16).padStart(2, '0')).join('');
  const val = parseInt(hex, 16);
  const bin = val.toString(2).padStart(32, '0');

  const majorPartA = bin.substring(1, 6);
  const majorPartB = bin.substring(10, 13);
  const major = parseInt(majorPartA + majorPartB, 2);

  const minor = parseInt(bin.substring(13, 17), 2);
  const patch = parseInt(bin.substring(17, 21), 2);
  const isBeta = bin[22] === '0';
  const build = parseInt(bin.substring(24), 2);

  const osCode = bin.substring(6, 10);
  let osName = 'Unknown';
  if (osCode === '1110') osName = 'Mac ARM64';
  else if (osCode === '1100') osName = 'Win';
  else if (osCode === '1101') osName = 'Mac Intel';

  return {
    versionStr: `v${major}.${minor}.${patch}`,
    major,
    minor,
    patch,
    osName,
    build,
    isBeta,
    rawHex: hex
  };
}

// Convert major byte to AE year
function byteToYear(byte) {
  // 0x5b is AE 2020 (v17 or base)
  // 0x5d = 2022 (v22), 0x5e = 2023 (v23), 0x5f = 2024 (v24), 0x60 = 2025 (v25), 0x61 = 2026 (v26)
  if (byte >= 0x50 && byte <= 0x75) {
    const ver = byte - 0x5b + 20;
    return 2000 + ver;
  }
  return null;
}

// Parse and inspect file
async function inspectFile(file) {
  const arrayBuffer = await file.arrayBuffer();
  const u8 = new Uint8Array(arrayBuffer);
  const ext = file.name.split('.').pop().toLowerCase();

  const inspection = {
    file,
    u8,
    ext,
    size: file.size,
    type: ext, // 'aep', 'ffx', 'aet', 'aepx'
    isValid: false,
    format: 'unknown',
    detectedVersion: 'Unknown',
    detectedYear: null,
    headOffset: -1,
    originalHeadBytes: null,
    buildInfo: null,
    xmpStrings: []
  };

  if (ext === 'aepx') {
    // XML format
    const text = new TextDecoder('utf-8', { fatal: false }).decode(u8.slice(0, 4000));
    if (text.includes('<?xml') || text.includes('<AfterEffectsProject')) {
      inspection.isValid = true;
      inspection.format = 'AEPX (XML)';
      const m = text.match(/bva="([0-9\.]+)"/i) || text.match(/app_version="([0-9\.]+)"/i) || text.match(/Adobe After Effects ([0-9]{4})/i);
      if (m) {
        inspection.detectedVersion = m[1];
        const yr = parseInt(m[1].split('.')[0]);
        inspection.detectedYear = yr > 2000 ? yr : (2000 + yr);
      }
    }
    return inspection;
  }

  // Binary RIFX formats (.aep, .ffx, .aet)
  const magic = String.fromCharCode(...u8.slice(0, 4));
  if (magic !== 'RIFX') {
    inspection.error = "This isn't a readable After Effects file. It may be damaged, or saved in another format.";
    return inspection;
  }

  const formType = String.fromCharCode(...u8.slice(8, 12));
  inspection.format = `RIFX (${formType})`;

  if (formType === 'FaFX') {
    // Preset file (.ffx)
    inspection.type = 'ffx';
    inspection.isValid = true;

    // Scan chunks for 'head'
    let pos = 12;
    const view = new DataView(arrayBuffer);
    while (pos + 8 <= u8.length) {
      const cid = String.fromCharCode(...u8.slice(pos, pos + 4));
      const csize = view.getUint32(pos + 4, false);
      if (cid === 'head') {
        inspection.headOffset = pos;
        inspection.originalHeadBytes = Array.from(u8.slice(pos + 8, pos + 8 + csize));
        // Byte 15 (pos + 8 + 7) is the version byte
        const verByte = u8[pos + 15];
        const year = byteToYear(verByte);
        if (year) {
          inspection.detectedYear = year;
          inspection.detectedVersion = `AE ${year} (0x${verByte.toString(16).toUpperCase()})`;
        }
        break;
      }
      pos += 8 + csize;
      if (pos % 2 === 1) pos++;
    }
  } else if (formType === 'Egg!') {
    // Project file (.aep / .aet)
    inspection.type = ext === 'aet' ? 'aet' : 'aep';
    inspection.isValid = true;

    // Scan chunks for 'head'
    let pos = 12;
    const view = new DataView(arrayBuffer);
    let headFound = false;
    while (pos + 8 <= Math.min(u8.length, 2048)) {
      const cid = String.fromCharCode(...u8.slice(pos, pos + 4));
      const csize = view.getUint32(pos + 4, false);
      if (cid === 'head') {
        headFound = true;
        inspection.headOffset = pos;
        const headData = u8.slice(pos + 8, pos + 8 + csize);
        inspection.originalHeadBytes = Array.from(headData);

        // headData[1] is major version byte
        const majorByte = headData[1];
        const year = byteToYear(majorByte);
        if (year) {
          inspection.detectedYear = year;
          inspection.detectedVersion = `AE ${year} (0x${majorByte.toString(16).toUpperCase()})`;
        }

        // Check build bytes at headData[4..8]
        if (headData.length >= 8) {
          inspection.buildInfo = decodeAEBuildBytes(headData.slice(4, 8));
          if (inspection.buildInfo && inspection.buildInfo.versionStr) {
            inspection.detectedVersion += ` - ${inspection.buildInfo.versionStr} (${inspection.buildInfo.osName})`;
          }
        }
        break;
      }
      pos += 8 + csize;
      if (pos % 2 === 1) pos++;
    }

    if (!headFound) {
      // Fallback search
      for (let i = 0; i < Math.min(u8.length - 8, 1024); i++) {
        if (u8[i] === 0x68 && u8[i+1] === 0x65 && u8[i+2] === 0x61 && u8[i+3] === 0x64) {
          inspection.headOffset = i;
          inspection.originalHeadBytes = Array.from(u8.slice(i + 8, i + 28));
          const majorByte = u8[i + 8 + 1];
          const year = byteToYear(majorByte);
          if (year) {
            inspection.detectedYear = year;
            inspection.detectedVersion = `AE ${year}`;
          }
          break;
        }
      }
    }
  }

  // Scan for XMP metadata strings
  try {
    const endSlice = u8.slice(Math.max(0, u8.length - 20000));
    const latin = new TextDecoder('latin1').decode(endSlice);
    const m = latin.match(/Adobe After Effects (20[0-9]{2})/g);
    if (m) {
      inspection.xmpStrings = Array.from(new Set(m));
      if (!inspection.detectedYear && m[0]) {
        const yr = parseInt(m[0].replace('Adobe After Effects ', ''));
        inspection.detectedYear = yr;
        inspection.detectedVersion = `AE ${yr} (from XMP)`;
      }
    }
  } catch (e) {
    console.debug('XMP scan error:', e);
  }

  return inspection;
}

// Replace an ASCII string with another of the same length directly in the bytes.
// Binary files must never go through TextDecoder/TextEncoder: bytes >= 0x80 would change.
function replaceAsciiInPlace(u8, from, to) {
  if (from.length !== to.length) throw new Error('replacement must keep the length');
  const f = Array.from(from, c => c.charCodeAt(0));
  const r = Array.from(to, c => c.charCodeAt(0));
  let count = 0;
  outer: for (let i = 0; i <= u8.length - f.length; i++) {
    for (let j = 0; j < f.length; j++) if (u8[i + j] !== f[j]) continue outer;
    u8.set(r, i);
    count++;
    i += f.length - 1;
  }
  return count;
}

function patchXmpYears(u8, targetYear, includeShort) {
  let patched = 0;
  for (let y = 2028; y > targetYear; y--) {
    // "Adobe After Effects 2026" also contains "After Effects 2026", so the short form covers both
    const from = includeShort ? `After Effects ${y}` : `Adobe After Effects ${y}`;
    const to = includeShort ? `After Effects ${targetYear}` : `Adobe After Effects ${targetYear}`;
    if (replaceAsciiInPlace(u8, from, to)) patched++;
  }
  return patched;
}

// Core Downgrader
function processDowngrade(item, targetYear, options = {}) {
  const { deepPatch = true, targetBuildHex = null } = options;
  const u8 = new Uint8Array(item.u8.slice(0)); // clone
  const diffs = [];

  const targetMajor = targetYear - 2000;
  // Formula: version byte = 0x5b + (targetMajor - 20)
  const targetByte = 0x5b + (targetMajor - 20);

  if (!item.isValid) throw new Error(item.error || 'Not an After Effects file');
  if ((item.type === 'ffx' || item.type === 'aep' || item.type === 'aet') && item.headOffset === -1) {
    throw new Error("Couldn't find the version header in this file");
  }

  if (item.type === 'ffx') {
    // Standard 16-byte head chunk matching official Adobe After Effects preset format:
    // 00000003 000000<targetByte> 00000001 01020000
    const targetHeadBytes = [
      0x00, 0x00, 0x00, 0x03,
      0x00, 0x00, 0x00, targetByte,
      0x00, 0x00, 0x00, 0x01,
      0x01, 0x02, 0x00, 0x00
    ];

    if (item.headOffset !== -1 && item.originalHeadBytes && item.originalHeadBytes.length >= 16) {
      for (let i = 0; i < 16; i++) {
        const off = item.headOffset + 8 + i;
        const oldVal = u8[off];
        const newVal = targetHeadBytes[i];
        if (oldVal !== newVal) {
          u8[off] = newVal;
          diffs.push({
            offset: off,
            chunk: `head (offset +${i})`,
            oldByte: oldVal,
            newByte: newVal
          });
        }
      }
    }

    // 2. Patch XMP metadata strings (same length, in place)
    if (deepPatch) {
      const xmpPatched = patchXmpYears(u8, targetYear, true);
      if (xmpPatched > 0) {
        diffs.push({
          chunk: 'XMP Metadata XML',
          description: `Updated ${xmpPatched} XMP version strings to AE ${targetYear}`
        });
      }
    }

    return { data: u8, diffs };
  } else if (item.type === 'aep' || item.type === 'aet') {
    // Project file (.aep)
    if (item.headOffset !== -1) {
      const headDataOffset = item.headOffset + 8;
      const majorOffset = headDataOffset + 1;
      const oldVal = u8[majorOffset];
      u8[majorOffset] = targetByte;

      diffs.push({
        offset: majorOffset,
        chunk: 'head (AEP major version byte)',
        oldByte: oldVal,
        newByte: targetByte
      });

      // Apply specific build hex if chosen
      if (targetBuildHex) {
        const cleanHex = targetBuildHex.replace(/[^0-9a-fA-F]/g, '');
        for (let i = 0; i < Math.min(cleanHex.length / 2, 8); i++) {
          const b = parseInt(cleanHex.substr(i * 2, 2), 16);
          const off = headDataOffset + i;
          const oldB = u8[off];
          if (oldB !== b) {
            u8[off] = b;
            diffs.push({
              offset: off,
              chunk: `head byte [${i}] (Build signature)`,
              oldByte: oldB,
              newByte: b
            });
          }
        }
      }
    }

    // Deep patch XMP metadata (same length, in place)
    if (deepPatch) {
      const xmpPatched = patchXmpYears(u8, targetYear, false);
      if (xmpPatched > 0) {
        diffs.push({
          chunk: 'XMP Metadata XML',
          description: `Synchronized ${xmpPatched} XMP version markers to AE ${targetYear}`
        });
      }
    }

    return { data: u8, diffs };
  } else if (item.type === 'aepx') {
    // XML format (.aepx)
    let text = new TextDecoder('utf-8').decode(u8);
    let count = 0;
    // AE 2021 and older are v18 and below, so the year doesn't give the version
    const targetVerStr = `${(VERSION_INFO[targetYear] || { major: targetMajor }).major}.0`;

    // Replace bva="..."
    text = text.replace(/bva="[0-9\.]+"/g, () => { count++; return `bva="${targetVerStr}"`; });
    text = text.replace(/app_version="[0-9\.]+"/g, () => { count++; return `app_version="${targetVerStr}"`; });
    for (let y = 2028; y >= 2018; y--) {
      if (y > targetYear) {
        text = text.replaceAll(`Adobe After Effects ${y}`, `Adobe After Effects ${targetYear}`);
      }
    }

    diffs.push({
      chunk: 'AEPX XML Attributes',
      description: `Updated ${count} XML project version attributes to ${targetVerStr}`
    });

    return { data: new TextEncoder().encode(text), diffs };
  }

  throw new Error('Unsupported file format');
}

// Generate output file name
function getOutputFilename(originalName, targetYear, namingPattern = 'suffix_year') {
  const parts = originalName.split('.');
  const ext = parts.pop();
  const base = parts.join('.');

  if (namingPattern === 'suffix_year') {
    return `${base}_AE${targetYear}.${ext}`;
  } else if (namingPattern === 'suffix_downgraded') {
    return `${base}_downgraded.${ext}`;
  } else if (namingPattern === 'prefix') {
    return `AE${targetYear}_${base}.${ext}`;
  }
  return `${base}.${ext}`;
}

// DOM Setup and Events
document.addEventListener('DOMContentLoaded', () => {
  const $ = (id) => document.getElementById(id);
  const dropZone = $('dropZone');
  const fileInput = $('fileInput');
  const folderInput = $('folderInput');
  const fileList = $('fileList');
  const queuePanel = $('queuePanel');
  const queueCount = $('queueCount');
  const resultHint = $('resultHint');
  const notice = $('notice');
  const btnDownloadZip = $('btnDownloadZip');
  const btnClearQueue = $('btnClearQueue');
  const targetYearSelect = $('targetYearSelect');
  const buildSelect = $('buildSelect');
  const osFilter = $('osFilter');
  const deepPatchSwitch = $('deepPatchSwitch');
  const namingSelect = $('namingSelect');
  const inspectorModal = $('inspectorModal');
  const modalClose = $('modalClose');
  const modalTitle = $('modalTitle');
  const modalBody = $('modalBody');

  let noticeTimer = null;
  function showNotice(text, kind = 'info') {
    notice.textContent = text;
    notice.className = `notice notice-${kind}`;
    notice.hidden = false;
    clearTimeout(noticeTimer);
    if (kind !== 'error') noticeTimer = setTimeout(() => { notice.hidden = true; }, 6000);
  }

  const targetYear = () => parseInt(targetYearSelect.value);

  // Build presets from builds-data.js
  function populateBuilds() {
    if (typeof AE_BUILDS === 'undefined') return;
    const year = targetYear();
    const os = osFilter.value;
    buildSelect.innerHTML = '<option value="">Automatic (recommended)</option>';
    AE_BUILDS.filter(b => {
      const matchYear = b.version.startsWith(year.toString()) || b.version.includes(`v${year - 2000}.`);
      const matchOS = os === 'all' || b.version.toLowerCase().includes(os.toLowerCase());
      return matchYear && matchOS;
    }).forEach(b => {
      const opt = document.createElement('option');
      opt.value = b.hex;
      opt.textContent = b.version;
      buildSelect.appendChild(opt);
    });
  }
  populateBuilds();

  // Example names follow the chosen version
  function updateNamingExamples() {
    const y = targetYear();
    const ex = { suffix_year: `name_AE${y}.aep`, suffix_downgraded: 'name_downgraded.aep', prefix: `AE${y}_name.aep`, original: 'name.aep (same as original)' };
    [...namingSelect.options].forEach(o => { o.textContent = ex[o.value] || o.textContent; });
  }
  updateNamingExamples();

  // Any setting change re-converts everything with the new settings
  targetYearSelect.addEventListener('change', () => { populateBuilds(); updateNamingExamples(); reconvertAll(); });
  osFilter.addEventListener('change', () => { populateBuilds(); reconvertAll(); });
  buildSelect.addEventListener('change', reconvertAll);
  deepPatchSwitch.addEventListener('change', reconvertAll);
  namingSelect.addEventListener('change', updateQueueUI);

  // Picking files
  $('btnPickFiles').addEventListener('click', (e) => { e.stopPropagation(); fileInput.click(); });
  $('btnPickFolder').addEventListener('click', (e) => { e.stopPropagation(); folderInput.click(); });
  dropZone.addEventListener('click', (e) => { if (!e.target.closest('button')) fileInput.click(); });
  dropZone.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target === dropZone) { e.preventDefault(); fileInput.click(); }
  });
  ['dragenter', 'dragover'].forEach(ev => dropZone.addEventListener(ev, (e) => { e.preventDefault(); dropZone.classList.add('dragover'); }));
  ['dragleave', 'drop'].forEach(ev => dropZone.addEventListener(ev, (e) => { e.preventDefault(); dropZone.classList.remove('dragover'); }));
  dropZone.addEventListener('drop', (e) => handleAddedFiles(Array.from(e.dataTransfer.files)));
  [fileInput, folderInput].forEach(input => input.addEventListener('change', () => {
    if (input.files.length) handleAddedFiles(Array.from(input.files));
    input.value = '';
  }));

  async function handleAddedFiles(files) {
    const valid = ['aep', 'ffx', 'aet', 'aepx'];
    const picked = files.filter(f => valid.includes(f.name.split('.').pop().toLowerCase()));
    const skipped = files.length - picked.length;
    if (picked.length === 0) {
      showNotice(`Nothing to convert. Use After Effects files: .aep, .aet, .aepx or .ffx.`, 'error');
      return;
    }
    notice.hidden = true;
    const added = [];
    for (const f of picked) {
      try {
        const item = await inspectFile(f);
        item.id = 'item_' + Math.random().toString(36).slice(2, 11);
        item.status = 'ready';
        item.targetYear = targetYear();
        item.resultData = null;
        item.diffs = [];
        fileQueue.push(item);
        added.push(item);
      } catch (err) {
        console.error('Could not read', f.name, err);
        showNotice(`Couldn't read ${f.name}: ${err.message}`, 'error');
      }
    }
    added.forEach(convert);
    updateQueueUI();
    const failed = added.filter(i => i.status === 'error').length;
    if (skipped) showNotice(`${skipped} file${skipped > 1 ? 's were' : ' was'} skipped because ${skipped > 1 ? "they aren't" : "it isn't"} an After Effects file.`, 'info');
    else if (failed) showNotice(`${failed} file${failed > 1 ? 's' : ''} couldn't be converted. See the list below.`, 'error');
    queuePanel.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'nearest' });
  }

  function convert(item) {
    item.targetYear = targetYear();
    try {
      const res = processDowngrade(item, item.targetYear, {
        deepPatch: deepPatchSwitch.checked,
        targetBuildHex: buildSelect.value || null
      });
      item.resultData = res.data;
      item.diffs = res.diffs;
      item.status = 'success';
      item.errorMsg = '';
    } catch (err) {
      console.error(err);
      item.status = 'error';
      item.resultData = null;
      item.errorMsg = err.message;
    }
  }

  function reconvertAll() {
    if (!fileQueue.length) return;
    fileQueue.forEach(convert);
    updateQueueUI();
    showNotice(`Re-converted ${fileQueue.length} file${fileQueue.length > 1 ? 's' : ''} for After Effects ${targetYear()}.`, 'success');
  }

  function updateQueueUI() {
    queueCount.textContent = fileQueue.length;
    queuePanel.hidden = fileQueue.length === 0;
    const done = fileQueue.filter(i => i.status === 'success');
    btnDownloadZip.hidden = done.length < 2;

    fileList.innerHTML = '';
    fileQueue.forEach(item => {
      const ok = item.status === 'success';
      const el = document.createElement('div');
      el.className = `file-row${ok ? '' : ' file-row-error'}`;
      el.innerHTML = `
        <span class="file-ext">${escapeHtml(item.type)}</span>
        <div class="file-meta-col">
          <div class="file-title" title="${escapeHtml(item.file.name)}">${escapeHtml(item.file.name)}</div>
          <div class="file-submeta">
            ${ok ? `<span class="tag-version source">${item.detectedYear ? `AE ${item.detectedYear}` : 'Unknown version'}</span><span aria-hidden="true">&rarr;</span><span class="tag-version target">AE ${item.targetYear}</span><span>${formatBytes(item.size)}</span>`
                 : `<span class="file-error">${escapeHtml(item.errorMsg || 'Could not convert')}</span>`}
          </div>
        </div>
        <div class="file-controls">
          ${ok ? `<button type="button" class="btn-link btn-inspect" data-id="${item.id}">Details</button>
                  <button type="button" class="btn btn-primary btn-sm btn-download" data-id="${item.id}">Download</button>` : ''}
          <button type="button" class="btn-icon btn-remove" data-id="${item.id}" aria-label="Remove ${escapeHtml(item.file.name)}">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
          </button>
        </div>`;
      fileList.appendChild(el);
    });

    resultHint.textContent = done.length
      ? `Open the downloaded file in After Effects ${targetYear()}. Anything that version doesn't have, such as newer effects or plugins you haven't installed, will show as missing. Keep your original file.`
      : '';
  }

  // One listener for all row buttons
  fileList.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-id]');
    if (!btn) return;
    const idx = fileQueue.findIndex(i => i.id === btn.dataset.id);
    if (idx === -1) return;
    const item = fileQueue[idx];
    if (btn.classList.contains('btn-download')) downloadItem(item);
    else if (btn.classList.contains('btn-inspect')) openInspectorModal(item);
    else if (btn.classList.contains('btn-remove')) { fileQueue.splice(idx, 1); updateQueueUI(); }
  });

  function saveBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  }

  function downloadItem(item) {
    saveBlob(new Blob([item.resultData], { type: 'application/octet-stream' }),
      getOutputFilename(item.file.name, item.targetYear, namingSelect.value));
  }

  btnDownloadZip.addEventListener('click', async () => {
    const done = fileQueue.filter(i => i.status === 'success' && i.resultData);
    if (!done.length) return;
    if (typeof JSZip === 'undefined') { showNotice('The ZIP tool is still loading. Try again in a moment.', 'error'); return; }
    const label = btnDownloadZip.textContent;
    btnDownloadZip.disabled = true;
    btnDownloadZip.textContent = 'Zipping...';
    try {
      const zip = new JSZip();
      const used = new Set();
      done.forEach(item => {
        let name = getOutputFilename(item.file.name, item.targetYear, namingSelect.value);
        // two files with the same name (from different folders) must not overwrite each other
        for (let n = 2; used.has(name); n++) name = name.replace(/(\.[^.]+)$/, ` (${n})$1`);
        used.add(name);
        zip.file(name, item.resultData);
      });
      saveBlob(await zip.generateAsync({ type: 'blob' }), `AfterEffects_${done[0].targetYear}_files.zip`);
    } catch (err) {
      console.error('ZIP failed:', err);
      showNotice('Could not create the ZIP: ' + err.message, 'error');
    } finally {
      btnDownloadZip.textContent = label;
      btnDownloadZip.disabled = false;
    }
  });

  btnClearQueue.addEventListener('click', () => {
    fileQueue.length = 0;
    notice.hidden = true;
    updateQueueUI();
  });

  // Details modal
  function openInspectorModal(item) {
    modalTitle.textContent = `${item.file.name} · Changes`;
    let diffsHtml = '';
    if (item.diffs && item.diffs.length) {
      diffsHtml = `
        <div class="modal-subhead">Bytes changed</div>
        <table class="hex-table" style="margin-bottom: 12px;">
          <thead><tr><th>Where</th><th>Offset</th><th>Before</th><th>After</th></tr></thead>
          <tbody>
            ${item.diffs.map(d => d.offset !== undefined ? `
              <tr>
                <td>${escapeHtml(d.chunk)}</td>
                <td>0x${d.offset.toString(16).toUpperCase()} (${d.offset})</td>
                <td><span class="diff-old">0x${d.oldByte.toString(16).padStart(2, '0').toUpperCase()}</span></td>
                <td><span class="diff-new">0x${d.newByte.toString(16).padStart(2, '0').toUpperCase()}</span></td>
              </tr>` : `
              <tr>
                <td>${escapeHtml(d.chunk)}</td>
                <td colspan="3" style="color: var(--color-success);">${escapeHtml(d.description)}</td>
              </tr>`).join('')}
          </tbody>
        </table>`;
    }
    let hexViewHtml = '';
    if (item.headOffset !== -1 && item.resultData) {
      const start = Math.max(0, item.headOffset - 8);
      const end = Math.min(item.resultData.length, item.headOffset + 36);
      const mods = item.diffs.map(d => d.offset);
      hexViewHtml = `
        <div class="modal-subhead">Header bytes (0x${start.toString(16).toUpperCase()} &ndash; 0x${end.toString(16).toUpperCase()})</div>
        <div class="hex-compare">
          <div><div class="hex-label">Original</div><div class="hex-dump-box">${formatHexDump(item.u8.slice(start, end), start, mods)}</div></div>
          <div><div class="hex-label">For AE ${item.targetYear}</div><div class="hex-dump-box">${formatHexDump(item.resultData.slice(start, end), start, mods, true)}</div></div>
        </div>`;
    }
    modalBody.innerHTML = `
      <div class="modal-facts">
        <div><span>Format</span> ${escapeHtml(item.format)}</div>
        <div><span>Original</span> ${escapeHtml(item.detectedVersion)}</div>
        <div><span>Now</span> AE ${item.targetYear}</div>
      </div>
      ${diffsHtml}
      ${hexViewHtml}`;
    inspectorModal.classList.add('open');
    modalClose.focus();
  }

  function formatHexDump(bytes, startOffset, modifiedOffsets = [], isNew = false) {
    const lines = [];
    for (let i = 0; i < bytes.length; i += 16) {
      const slice = bytes.slice(i, i + 16);
      const lineOffset = (startOffset + i).toString(16).padStart(6, '0').toUpperCase();
      const hexParts = Array.from(slice).map((b, idx) => {
        const hex = b.toString(16).padStart(2, '0').toUpperCase();
        return modifiedOffsets.includes(startOffset + i + idx) ? `<span class="${isNew ? 'diff-new' : 'diff-old'}">${hex}</span>` : hex;
      }).join(' ');
      const ascii = escapeHtml(Array.from(slice).map(b => (b >= 32 && b <= 126) ? String.fromCharCode(b) : '.').join(''));
      lines.push(`${lineOffset}:  ${hexParts} | ${ascii}`);
    }
    return lines.join('\n');
  }

  const closeModal = () => inspectorModal.classList.remove('open');
  modalClose.addEventListener('click', closeModal);
  inspectorModal.addEventListener('click', (e) => { if (e.target === inspectorModal) closeModal(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && inspectorModal.classList.contains('open')) closeModal(); });
});

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function formatBytes(bytes, decimals = 1) {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
}

