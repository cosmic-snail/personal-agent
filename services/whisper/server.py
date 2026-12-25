import os
import tempfile
import threading
import time
from pathlib import Path

from fastapi import FastAPI, File, HTTPException, UploadFile
from faster_whisper import WhisperModel

MODEL_NAME = os.environ.get("WHISPER_MODEL", "large-v3-turbo")
DEVICE = os.environ.get("WHISPER_DEVICE", "cuda")
COMPUTE_TYPE = os.environ.get("WHISPER_COMPUTE_TYPE", "float16")
IDLE_UNLOAD_SECONDS = int(os.environ.get("WHISPER_IDLE_UNLOAD_SECONDS", "300"))

app = FastAPI(title="Personal Agent Whisper Service")

_lock = threading.Lock()
_model: WhisperModel | None = None
_last_used: float = 0.0


def _get_model() -> WhisperModel:
    global _model, _last_used
    if _model is None:
        _model = WhisperModel(MODEL_NAME, device=DEVICE, compute_type=COMPUTE_TYPE)
    _last_used = time.monotonic()
    return _model


def _unload_if_idle() -> None:
    global _model
    while True:
        time.sleep(30)
        with _lock:
            if _model is not None and (time.monotonic() - _last_used) > IDLE_UNLOAD_SECONDS:
                _model = None
                try:
                    import gc
                    gc.collect()
                except Exception:
                    pass


threading.Thread(target=_unload_if_idle, daemon=True).start()


@app.get("/health")
def health():
    return {
        "status": "ok",
        "model": MODEL_NAME,
        "device": DEVICE,
        "compute_type": COMPUTE_TYPE,
        "loaded": _model is not None,
    }


@app.post("/unload")
def unload():
    """VRAM 互斥锁回调：释放 Whisper 显存给 ComfyUI/Wan2.2"""
    global _model
    with _lock:
        was_loaded = _model is not None
        _model = None
        import gc
        gc.collect()
    return {"unloaded": was_loaded}


@app.post("/extract-pdf")
async def extract_pdf(file: UploadFile = File(...), max_pages: int = 40):
    """快速提取 PDF 文本与元数据（支持论文、报告、电子书）"""
    import fitz

    data = await file.read()
    if not data:
        raise HTTPException(status_code=400, detail="empty pdf file")

    try:
        doc = fitz.open(stream=data, filetype="pdf")
        total_pages = len(doc)
        pages_to_read = min(total_pages, max(1, max_pages))
        parts: list[str] = []
        for idx in range(pages_to_read):
            page_text = doc[idx].get_text("text").strip()
            if page_text:
                parts.append(f"--- Page {idx + 1} ---\n{page_text}")
        meta = doc.metadata or {}
        doc.close()
        full_text = "\n\n".join(parts).strip()
        return {
            "title": (meta.get("title") or "").strip(),
            "author": (meta.get("author") or "").strip(),
            "total_pages": total_pages,
            "extracted_pages": pages_to_read,
            "chars": len(full_text),
            "text": full_text[:30000],
        }
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"PDF parse failed: {exc}") from exc


@app.post("/transcribe")
async def transcribe(file: UploadFile = File(...), language: str | None = None):
    data = await file.read()
    if not data:
        raise HTTPException(status_code=400, detail="empty audio file")

    suffix = Path(file.filename or "audio.opus").suffix or ".opus"
    tmp_path: str | None = None
    try:
        with tempfile.NamedTemporaryFile(delete=False, suffix=suffix) as tmp:
            tmp.write(data)
            tmp_path = tmp.name

        t0 = time.perf_counter()
        with _lock:
            model = _get_model()
            segments, info = model.transcribe(
                tmp_path,
                language=language or None,
                beam_size=5,
                vad_filter=True,
            )
            text = "".join(seg.text for seg in segments).strip()
        elapsed = round(time.perf_counter() - t0, 2)
        return {
            "text": text,
            "language": info.language,
            "duration": round(info.duration, 2),
            "elapsed_sec": elapsed,
        }
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    finally:
        if tmp_path:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
