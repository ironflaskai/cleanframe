# CleanFrame

Private MP4 cleaner for AI/platform provenance tags.

Removes:

- H.264 `user_data_unregistered` SEI tags (for example `kling-ai`, x264 encoder strings)
- MP4 metadata boxes including C2PA/`uuid` manifests (for example Seedance / BytePlus)
- Common container timestamps and compressor labels

Video and audio are not re-encoded.

## Use in the browser (Vercel / static)

Open the deployed site, drop an MP4, clean, download. Processing happens in your browser — the file is not uploaded to a server.

## Use locally with optional FFmpeg remux

```powershell
.\start-local.ps1
```

Then open http://127.0.0.1:8765

Local mode can remux with the bundled FFmpeg after the targeted clean.

## Limits

- MP4 / M4V
- AVC / H.264 video
- Up to 512 MB

Absence of markers does not prove content is non-AI. Invisible pixel watermarks and classifier signals are out of scope for this tool.
