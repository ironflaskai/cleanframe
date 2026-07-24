const $ = (id) => document.getElementById(id);
const input = $('file-input');
const dropzone = $('dropzone');
const fileCard = $('file-card');
const cleanButton = $('clean-button');
const errorBox = $('error');
let selectedFile = null;
let previewUrl = null;
let downloadUrl = null;
let localApi = false;

const statusController = new AbortController();
const statusTimer = setTimeout(() => statusController.abort(), 1500);
fetch('/api/status', { signal: statusController.signal })
  .then((response) => {
    if (!response.ok || !(response.headers.get('content-type') || '').includes('application/json')) {
      throw new Error('no local api');
    }
    return response.json();
  })
  .then((status) => {
    localApi = Boolean(status?.ffmpeg || status);
    const pipeline = $('pipeline-status');
    pipeline.classList.toggle('ready', true);
    if (status?.ffmpeg) {
      pipeline.lastChild.textContent = ' Local FFmpeg remux available';
      $('mode-pill').lastChild.textContent = ' Local + browser';
    } else {
      pipeline.lastChild.textContent = ' Browser cleaner ready · files stay on this device';
    }
  })
  .catch(() => {
    localApi = false;
    const pipeline = $('pipeline-status');
    pipeline.classList.add('ready');
    pipeline.lastChild.textContent = ' Browser cleaner ready · files stay on this device';
  })
  .finally(() => clearTimeout(statusTimer));

const readableSize = (bytes) => bytes > 1024 ** 2
  ? `${(bytes / 1024 ** 2).toFixed(1)} MB`
  : `${Math.ceil(bytes / 1024)} KB`;

function showError(message) {
  errorBox.textContent = message;
  errorBox.hidden = false;
}

function reset() {
  selectedFile = null;
  input.value = '';
  fileCard.hidden = true;
  dropzone.hidden = false;
  $('findings').hidden = true;
  cleanButton.disabled = true;
  $('button-label').textContent = 'Select a video to begin';
  errorBox.hidden = true;
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = null;
}

function shortLabel(labels = []) {
  return labels.map((label) => (label.length > 48 ? `${label.slice(0, 45)}…` : label));
}

async function inspectWithFallback(file) {
  if (localApi) {
    try {
      const response = await fetch('/api/inspect', { method: 'POST', body: file });
      const report = await response.json();
      if (!response.ok) throw new Error(report.error || 'This video could not be inspected.');
      return report;
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }
  }
  const buffer = await file.arrayBuffer();
  return CleanFrame.inspectVideo(buffer);
}

async function cleanWithFallback(file) {
  if (localApi) {
    try {
      const response = await fetch('/api/clean', {
        method: 'POST',
        headers: { 'X-Filename': file.name },
        body: file,
      });
      if (!response.ok) {
        const payload = await response.json();
        throw new Error(payload.error || 'The video could not be cleaned.');
      }
      const blob = await response.blob();
      const encoded = response.headers.get('X-Cleaner-Report');
      const report = encoded ? JSON.parse(atob(encoded.replace(/-/g, '+').replace(/_/g, '/'))) : {};
      const disposition = response.headers.get('Content-Disposition') || '';
      const filename = disposition.match(/filename="([^"]+)"/)?.[1] || `${file.name.replace(/\.mp4$/i, '')}-clean.mp4`;
      return { blob, report, filename };
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }
  }
  const buffer = await file.arrayBuffer();
  const { bytes, report } = await CleanFrame.cleanVideo(buffer);
  const stem = file.name.replace(/\.m(p4|4v)$/i, '') || 'video';
  return {
    blob: new Blob([bytes], { type: 'video/mp4' }),
    report,
    filename: `${stem}-clean.mp4`,
  };
}

async function selectFile(file) {
  reset();
  if (!file || !(/\.m(p4|4v)$/i.test(file.name) || file.type === 'video/mp4')) {
    showError('Choose an MP4 or M4V video.');
    return;
  }
  if (file.size > 512 * 1024 * 1024) {
    showError('That file is larger than the 512 MB limit.');
    return;
  }
  selectedFile = file;
  dropzone.hidden = true;
  fileCard.hidden = false;
  $('file-name').textContent = file.name;
  $('file-size').textContent = readableSize(file.size);
  previewUrl = URL.createObjectURL(file);
  $('preview').src = previewUrl;
  const scanRow = $('scan-row');
  scanRow.classList.remove('done');
  scanRow.querySelector('span').textContent = 'Reading video structure…';
  try {
    const report = await inspectWithFallback(file);
    if (selectedFile !== file) return;
    const labels = shortLabel(report.embedded_labels || []);
    const tagLabel = labels.length ? ` · ${labels.join(', ')}` : '';
    $('tag-count').textContent = `${report.embedded_tags}${tagLabel}`;
    $('box-count').textContent = report.metadata_boxes;
    $('codec').textContent = (report.codecs || []).join(', ') || 'Unknown';
    $('findings').hidden = false;
    scanRow.classList.add('done');
    scanRow.querySelector('span').textContent = report.embedded_tags || report.metadata_boxes
      ? 'Metadata found — ready to clean'
      : 'No removable tags found — you can still normalize it';
    cleanButton.disabled = false;
    $('button-label').textContent = 'Clean video metadata';
  } catch (error) {
    if (selectedFile === file) {
      scanRow.querySelector('span').textContent = 'Could not read this video';
      showError(error.message);
    }
  }
}

dropzone.addEventListener('click', () => input.click());
input.addEventListener('change', () => selectFile(input.files[0]));
['dragenter', 'dragover'].forEach((eventName) => dropzone.addEventListener(eventName, (event) => {
  event.preventDefault(); dropzone.classList.add('dragging');
}));
['dragleave', 'drop'].forEach((eventName) => dropzone.addEventListener(eventName, (event) => {
  event.preventDefault(); dropzone.classList.remove('dragging');
}));
dropzone.addEventListener('drop', (event) => selectFile(event.dataTransfer.files[0]));
$('remove-file').addEventListener('click', reset);

cleanButton.addEventListener('click', async () => {
  if (!selectedFile) return;
  cleanButton.disabled = true;
  cleanButton.classList.add('working');
  $('button-label').textContent = 'Cleaning & verifying…';
  errorBox.hidden = true;
  try {
    const { blob, report, filename } = await cleanWithFallback(selectedFile);
    if (downloadUrl) URL.revokeObjectURL(downloadUrl);
    downloadUrl = URL.createObjectURL(blob);
    $('download-button').href = downloadUrl;
    $('download-button').download = filename;
    $('removed-tags').textContent = report.embedded_tags_removed ?? 0;
    $('removed-boxes').textContent = report.metadata_boxes_removed ?? 0;
    const removedNames = report.embedded_labels_removed?.length
      ? ` · removed ${shortLabel(report.embedded_labels_removed).join(', ')}`
      : '';
    const remuxed = report.ffmpeg_remuxed ? ` · FFmpeg ${report.ffmpeg_version} remuxed` : ' · browser clean';
    $('result-copy').textContent = `Verified clean · ${readableSize(blob.size)} · no re-encoding${remuxed}${removedNames}`;
    $('result-modal').hidden = false;
  } catch (error) {
    showError(error.message);
  } finally {
    cleanButton.disabled = false;
    cleanButton.classList.remove('working');
    $('button-label').textContent = 'Clean video metadata';
  }
});

function closeModal() { $('result-modal').hidden = true; }
$('modal-close').addEventListener('click', closeModal);
$('again-button').addEventListener('click', () => { closeModal(); reset(); input.click(); });
$('result-modal').addEventListener('click', (event) => { if (event.target === $('result-modal')) closeModal(); });
document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeModal(); });
