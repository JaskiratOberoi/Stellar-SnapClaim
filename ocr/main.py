"""Receipt OCR service.

POST /ocr with the raw image or PDF bytes (Content-Type image/* or
application/pdf) returns the printed rows in reading order:

    {"width": 993, "height": 2644, "engine": "pp-ocrv6", "lines": [{"text": "...",
      "score": 0.97, "box": [[x, y], [x, y], [x, y], [x, y]], "parts": ["...", "..."], "size": 31.5}, ...]}

How a photo is read:

1. Find the receipt. A quick detection pass over a small copy of the photo
   finds every piece of print. The receipt is the column where print is
   densest, so anything beside it (a notepad, a menu, a hand-written list) is
   left out, and the photo is turned straight by the print's own tilt.
2. Read it. The receipt alone is brought to a size where its letters are about
   50 px tall and read with PaddleOCR's PP-OCRv6 models (through RapidOCR and
   ONNX Runtime, on the CPU). Rows the fast reader was unsure of get a second
   reading from the larger model.
   A photo taken sideways or upside down is turned upright first.
3. Put it in rows. Pieces of print are joined left to right into the rows a
   person would read, following each row's slope so curled paper does not
   split "GRAND TOTAL" from its amount.

Field parsing (merchant, date, totals) happens in the API, which knows the
company's categories. No keys and no network calls at run time: the models
are downloaded once when the image is built.
"""
from __future__ import annotations

import io
import logging
import math
import os
import time
from typing import Any

import cv2
import numpy as np
from fastapi import FastAPI, HTTPException, Request
from PIL import Image, ImageOps
from rapidocr import RapidOCR
from rapidocr.utils.typings import LangDet, LangRec, ModelType, OCRVersion

logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
log = logging.getLogger("ocr")
app = FastAPI(title="SnapClaim OCR")

THREADS = int(os.environ.get("OCR_THREADS", "4"))
FIND_SIDE = 1280      # px: the long side of the copy the receipt is looked for in
TEXT_HEIGHT = 52.0    # px: how tall a line of print should be when it is read
MAX_SIDE = 3600       # px: the long side of the picture that is read, at most
MOST_ENLARGE = 1.6    # a small picture is never blown up by more than this
UNSURE = 0.93         # rows read with less confidence than this get the larger reader's opinion


def engine(rec: ModelType) -> RapidOCR:
    return RapidOCR(params={
        "Det.ocr_version": OCRVersion.PPOCRV6, "Det.lang_type": LangDet.EN, "Det.model_type": ModelType.SMALL,
        "Rec.ocr_version": OCRVersion.PPOCRV6, "Rec.lang_type": LangRec.EN, "Rec.model_type": rec,
        "Global.max_side_len": 4000, "Global.log_level": "error",
        "EngineConfig.onnxruntime.intra_op_num_threads": THREADS,
    })


# Two readers share one detector model: the fast one reads everything, the larger one re-reads what it was unsure of.
fast = engine(ModelType.SMALL)
strong = engine(ModelType.MEDIUM)


def to_image(data: bytes, content_type: str) -> np.ndarray:
    """The upload as a BGR picture, upright. A PDF gives its first page."""
    try:
        if content_type == "application/pdf":
            import pypdfium2 as pdfium

            pdf = pdfium.PdfDocument(data)
            if len(pdf) == 0:
                raise HTTPException(422, "empty_pdf")
            img = pdf[0].render(scale=3).to_pil()  # ~216 dpi: small print on an invoice stays legible
            pdf.close()
        else:
            img = ImageOps.exif_transpose(Image.open(io.BytesIO(data)))  # phones store rotation in EXIF
        return np.asarray(img.convert("RGB"))[:, :, ::-1].copy()
    except HTTPException:
        raise
    except Exception as e:  # noqa: BLE001
        raise HTTPException(422, f"bad_image:{e.__class__.__name__}") from e


def detect(img: np.ndarray) -> np.ndarray:
    """Every piece of print in the picture, as four-cornered boxes in its own coordinates."""
    h, w = img.shape[:2]
    s = min(1.0, FIND_SIDE / max(h, w))
    small = cv2.resize(img, (int(w * s), int(h * s)), interpolation=cv2.INTER_AREA) if s < 1 else img
    res = fast(small, use_det=True, use_cls=False, use_rec=False)
    if res.boxes is None or len(res.boxes) == 0:
        return np.zeros((0, 4, 2), dtype=np.float32)
    return np.array(res.boxes, dtype=np.float32) / s


def upside_down(img: np.ndarray, boxes: np.ndarray) -> bool:
    """Whether the print reads better turned half way round, judged by reading a few of the longest pieces both ways."""
    spans = sorted(boxes, key=lambda b: -(b[:, 0].max() - b[:, 0].min()))[:6]
    upright, turned = [], []
    for b in spans:
        x0, x1, y0, y1 = int(max(b[:, 0].min(), 0)), int(b[:, 0].max()), int(max(b[:, 1].min(), 0)), int(b[:, 1].max())
        piece = img[y0:y1, x0:x1]
        if piece.shape[0] < 8 or piece.shape[1] < 16:
            continue
        for seen, into in ((piece, upright), (cv2.rotate(piece, cv2.ROTATE_180), turned)):
            res = fast(seen, use_det=False, use_cls=False, use_rec=True)
            into.append(float(res.scores[0]) if res.scores else 0.0)
    return len(upright) >= 2 and float(np.mean(turned)) > float(np.mean(upright)) + 0.1


def find_receipt(img: np.ndarray) -> tuple[np.ndarray, str]:
    """Turns the photo straight and cuts it down to the receipt. Returns the picture to read and a note for the log."""
    boxes = detect(img)
    if len(boxes) < 3:
        return img, "too little print to find a receipt"
    h, w = img.shape[:2]

    # Lying on its side: most print runs up the page rather than across it. Turn it and look again.
    wide = np.hypot(boxes[:, 1, 0] - boxes[:, 0, 0], boxes[:, 1, 1] - boxes[:, 0, 1])
    tall = np.hypot(boxes[:, 3, 0] - boxes[:, 0, 0], boxes[:, 3, 1] - boxes[:, 0, 1])
    turned = ""
    if np.median(tall / np.maximum(wide, 1)) > 1.5:
        img = cv2.rotate(img, cv2.ROTATE_90_CLOCKWISE)
        boxes = detect(img)
        turned = "turned a quarter, "
        if len(boxes) < 3:
            return img, turned + "too little print to find a receipt"
        h, w = img.shape[:2]
        wide = np.hypot(boxes[:, 1, 0] - boxes[:, 0, 0], boxes[:, 1, 1] - boxes[:, 0, 1])
        tall = np.hypot(boxes[:, 3, 0] - boxes[:, 0, 0], boxes[:, 3, 1] - boxes[:, 0, 1])

    # Upside down: the print reads better turned half way round. Turn the picture and its boxes with it.
    if upside_down(img, boxes):
        img = cv2.rotate(img, cv2.ROTATE_180)
        boxes = (np.array([w, h], dtype=np.float32) - boxes)[:, [2, 3, 0, 1], :]
        turned += "turned the right way up, "

    # Tilt: the median slope of the long pieces of print.
    long = wide > 2.5 * tall
    slopes = np.degrees(np.arctan2(boxes[long, 1, 1] - boxes[long, 0, 1], boxes[long, 1, 0] - boxes[long, 0, 0]))
    angle = float(np.median(slopes)) if len(slopes) else 0.0
    if 0.7 < abs(angle) < 30:
        m = cv2.getRotationMatrix2D((w / 2, h / 2), angle, 1.0)
        cos, sin = abs(m[0, 0]), abs(m[0, 1])
        nw, nh = int(h * sin + w * cos), int(h * cos + w * sin)
        m[0, 2] += nw / 2 - w / 2
        m[1, 2] += nh / 2 - h / 2
        img = cv2.warpAffine(img, m, (nw, nh), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
        pts = boxes.reshape(-1, 2)
        boxes = (np.hstack([pts, np.ones((len(pts), 1), dtype=np.float32)]) @ m.T).reshape(-1, 4, 2)
        h, w = nh, nw
    else:
        angle = 0.0

    x0, x1 = boxes[:, :, 0].min(axis=1), boxes[:, :, 0].max(axis=1)
    y0, y1 = boxes[:, :, 1].min(axis=1), boxes[:, :, 1].max(axis=1)
    # Where print is densest across the picture: each box adds its height to the columns it covers.
    cover = np.zeros(w + 1, dtype=np.float32)
    for a, b, t, u in zip(x0, x1, y0, y1):
        cover[int(max(a, 0)):int(min(b, w))] += u - t
    k = max(3, int(w * 0.01)) | 1
    smooth = np.convolve(cover, np.ones(k) / k, mode="same")
    on = smooth > 0.06 * smooth.max()
    # Stretches of print, with gaps narrower than 2.5% of the width bridged (the gutter between an item and its price).
    runs: list[list[int]] = []
    start = None
    for i, v in enumerate(on):
        if v and start is None:
            start = i
        if not v and start is not None:
            if runs and start - runs[-1][1] < 0.025 * w:
                runs[-1][1] = i
            else:
                runs.append([start, i])
            start = None
    if start is not None:
        if runs and start - runs[-1][1] < 0.025 * w:
            runs[-1][1] = len(on)
        else:
            runs.append([start, len(on)])
    band = max(runs, key=lambda r: float(smooth[r[0]:r[1]].sum()))
    mid = (x0 + x1) / 2
    inside = (mid >= band[0]) & (mid <= band[1])
    if inside.sum() < 3:
        return img, turned + "no column of print stood out"

    line = float(np.median((y1 - y0)[inside]))
    pad = 1.2 * line
    cx0, cx1 = max(0, int(band[0] - pad)), min(w, int(band[1] + pad))
    cy0, cy1 = max(0, int(y0[inside].min() - pad)), min(h, int(y1[inside].max() + pad))
    crop = img[cy0:cy1, cx0:cx1]
    scale = min(TEXT_HEIGHT / max(line, 1.0), MOST_ENLARGE, MAX_SIDE / max(crop.shape[:2]))
    if abs(scale - 1) > 0.08:
        crop = cv2.resize(crop, (max(1, int(crop.shape[1] * scale)), max(1, int(crop.shape[0] * scale))), interpolation=cv2.INTER_AREA if scale < 1 else cv2.INTER_CUBIC)
    note = f"{turned}tilt {angle:+.1f} deg, kept {int(inside.sum())} of {len(boxes)} pieces, print {line:.0f}px x{scale:.2f}"
    return crop, note


def read(img: np.ndarray) -> tuple[list[dict[str, Any]], int]:
    """Every piece of print in the picture with what it says. Also how many the larger reader was asked about."""
    res = fast(img, use_det=True, use_cls=True, use_rec=True)  # the flags stick between calls, so all three are said
    items: list[dict[str, Any]] = []
    asked = 0
    if res.boxes is None:
        return items, asked
    for box, text, score in zip(res.boxes, res.txts, res.scores):
        xs = [float(p[0]) for p in box]
        ys = [float(p[1]) for p in box]
        dx, dy = box[1][0] - box[0][0], box[1][1] - box[0][1]
        height = float(math.hypot(box[3][0] - box[0][0], box[3][1] - box[0][1]))
        it = {
            "text": str(text).strip(), "score": float(score), "x0": min(xs), "x1": max(xs), "y0": min(ys), "y1": max(ys),
            "cx": sum(xs) / 4, "cy": sum(ys) / 4, "h": height, "slope": float(dy / dx) if dx > 2 * height else 0.0,
        }
        if it["score"] < UNSURE:
            p = int(0.15 * height)
            piece = img[max(0, int(it["y0"]) - p):int(it["y1"]) + p, max(0, int(it["x0"]) - p):int(it["x1"]) + p]
            if piece.size:
                asked += 1
                again = strong(piece, use_det=False, use_cls=False, use_rec=True)
                if again.txts and again.scores[0] > it["score"] and str(again.txts[0]).strip():
                    it["text"], it["score"] = str(again.txts[0]).strip(), float(again.scores[0])
        if it["text"]:
            items.append(it)
    return items, asked


def merge_rows(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Joins pieces of print into rows, left to right, following each row's own slope."""
    rows: list[list[dict[str, Any]]] = []
    for it in sorted(items, key=lambda i: i["x0"]):
        best, gap = None, None
        for row in rows:
            last = row[-1]
            # Where the row would be by the time it reaches this piece, going by the slope of its last one.
            d = abs(it["cy"] - (last["cy"] + last["slope"] * (it["cx"] - last["cx"])))
            if d < 0.55 * max(it["h"], last["h"]) and it["x0"] >= last["x0"] and (gap is None or d < gap):
                best, gap = row, d
        if best is not None:
            best.append(it)
        else:
            rows.append([it])
    rows.sort(key=lambda r: sum(i["cy"] for i in r) / len(r))
    out = []
    for row in rows:
        x0, x1 = min(i["x0"] for i in row), max(i["x1"] for i in row)
        y0, y1 = min(i["y0"] for i in row), max(i["y1"] for i in row)
        out.append({
            "text": "  ".join(i["text"] for i in row),
            "score": round(float(min(i["score"] for i in row)), 3),
            "box": [[x0, y0], [x1, y0], [x1, y1], [x0, y1]],
            "parts": [i["text"] for i in row],
            # How tall the print itself is. The box above is upright, so for a tilted row it is taller than the letters.
            "size": round(float(np.median([i["h"] for i in row])), 1),
        })
    return out


def warm() -> int:
    """Reads a made-up bill with both readers. Run while the image is built, it makes them fetch their models; returns how many rows it read."""
    img = np.full((420, 900, 3), 255, dtype=np.uint8)
    for i, text in enumerate(["SNAPCLAIM TEST BILL", "Date: 04/12/2026", "Masala Tea  2  50.00  100.00", "Grand Total  100.00"]):
        cv2.putText(img, text, (40, 80 + 90 * i), cv2.FONT_HERSHEY_SIMPLEX, 1.4, (20, 20, 20), 3, cv2.LINE_AA)
    crop, _ = find_receipt(img)
    items, _ = read(crop)
    strong(crop[:120], use_det=False, use_cls=False, use_rec=True)
    return len(merge_rows(items))


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok", "engine": "pp-ocrv6"}


@app.post("/ocr")
async def ocr(request: Request) -> dict[str, Any]:
    data = await request.body()
    if not data:
        raise HTTPException(400, "empty_body")
    content_type = (request.headers.get("content-type") or "application/octet-stream").split(";")[0].strip().lower()
    started = time.time()
    img, note = find_receipt(to_image(data, content_type))
    items, asked = read(img)
    lines = merge_rows(items)
    log.info("ocr: %dx%d, %d rows, %d re-read, %.1fs (%s)", img.shape[1], img.shape[0], len(lines), asked, time.time() - started, note)
    return {"width": int(img.shape[1]), "height": int(img.shape[0]), "engine": "pp-ocrv6", "lines": lines}
