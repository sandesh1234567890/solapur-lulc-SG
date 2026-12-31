"""
Solapur District LULC Analysis Platform — FastAPI Backend.

Serves the production GIS web workspace (web/) and provides real endpoints:
  - GET  /api/health         Backend & package diagnostics
  - GET  /api/gee/status     Google Earth Engine authentication status
  - POST /api/gee/run        Trigger Sentinel-2 / GEE export pipeline (when authed)
  - POST /api/classify       Real 5-class spectral/texture image classifier (PNG/JPG/TIFF)
  - POST /api/analyze-aoi    Spherical geodesic area & taluka intersection for drawn polygons
  - GET  /api/dataset        Serves live GEE export if present, else bundled taluka data
"""

from __future__ import annotations

import base64
import io
import json
import math
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

import numpy as np
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from PIL import Image
from pydantic import BaseModel, Field

try:
    from scipy.ndimage import median_filter as _scipy_median_filter, sobel as _scipy_sobel
    HAS_SCIPY = True
except ImportError:
    HAS_SCIPY = False


def sobel(arr: np.ndarray, axis: int = -1) -> np.ndarray:
    """Sobel gradient matching scipy.ndimage.sobel with pure-NumPy fallback."""
    if HAS_SCIPY:
        return _scipy_sobel(arr, axis=axis)
    p = np.pad(arr.astype(np.float32, copy=False), 1, mode="edge")
    if axis == 1 or axis == -1:
        return (
            (p[:-2, 2:] + 2.0 * p[1:-1, 2:] + p[2:, 2:])
            - (p[:-2, :-2] + 2.0 * p[1:-1, :-2] + p[2:, :-2])
        )
    return (
        (p[2:, :-2] + 2.0 * p[2:, 1:-1] + p[2:, 2:])
        - (p[:-2, :-2] + 2.0 * p[:-2, 1:-1] + p[:-2, 2:])
    )


def median_filter(arr: np.ndarray, size: int = 3) -> np.ndarray:
    """Chunked 2D median filter matching scipy.ndimage.median_filter with pure-NumPy fallback."""
    if HAS_SCIPY:
        return _scipy_median_filter(arr, size=size)
    k = size // 2
    h, w = arr.shape
    padded = np.pad(arr, k, mode="edge")
    out = np.empty_like(arr)
    chunk = 128
    for r0 in range(0, h, chunk):
        r1 = min(h, r0 + chunk)
        win = np.lib.stride_tricks.sliding_window_view(padded[r0 : r1 + 2 * k, :], (size, size))
        flat = win.reshape(r1 - r0, w, size * size)
        out[r0:r1] = np.median(flat, axis=2).astype(arr.dtype, copy=False)
    return out

ROOT = Path(__file__).resolve().parents[1]
WEB_DIR = ROOT / "web"
DATA_DIR = WEB_DIR / "data"
TALUKAS_PATH = DATA_DIR / "solapur-talukas.geojson"
GEE_EXPORT_PATH = DATA_DIR / "solapur-gee-export.json"
GEE_SCRIPT = ROOT / "pipeline" / "gee_export_solapur.py"


def _read_dotenv_project() -> str | None:
    env_file = ROOT / ".env"
    if not env_file.exists():
        return None
    for line in env_file.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line.startswith("GEE_PROJECT_ID="):
            val = line.split("=", 1)[1].strip().strip('"').strip("'")
            return val or None
    return None

try:
    import rasterio  # type: ignore
    HAS_RASTERIO = True
except ImportError:
    HAS_RASTERIO = False

try:
    import ee  # type: ignore
    HAS_EE = True
except ImportError:
    HAS_EE = False

# Exact 5-class palette from project specification (rk.pdf)
CLASS_META = [
    {"id": "agri",  "code": 0, "name": "Agricultural Land",  "rgb": (34, 197, 94),  "hex": "#22c55e"},
    {"id": "water", "code": 1, "name": "Water Bodies",       "rgb": (59, 130, 246), "hex": "#3b82f6"},
    {"id": "built", "code": 2, "name": "Built-up Area",      "rgb": (239, 68, 68),  "hex": "#ef4444"},
    {"id": "open",  "code": 3, "name": "Open / Barren Land", "rgb": (234, 179, 8),  "hex": "#eab308"},
    {"id": "veg",   "code": 4, "name": "Vegetation",         "rgb": (21, 128, 61),  "hex": "#15803d"},
]
PALETTE = np.array([c["rgb"] for c in CLASS_META], dtype=np.uint8)

app = FastAPI(title="Solapur LULC GIS API", version="2.0.0")

# Cached taluka GeoJSON for fast AOI spatial queries
_TALUKAS_FC: dict[str, Any] = {}
_GEE_JOB: dict[str, Any] = {"running": False, "started_at": None, "finished_at": None, "returncode": None, "log": ""}


def _load_talukas() -> dict[str, Any]:
    global _TALUKAS_FC
    if not _TALUKAS_FC and TALUKAS_PATH.exists():
        _TALUKAS_FC = json.loads(TALUKAS_PATH.read_text(encoding="utf-8"))
    return _TALUKAS_FC


def _gee_credentials_present() -> bool:
    cred_path = Path.home() / ".config" / "earthengine" / "credentials"
    return cred_path.exists() and cred_path.stat().st_size > 10


def _ring_area_km2(ring: list[list[float]]) -> float:
    r = 6371.0088
    n = len(ring)
    if n < 3:
        return 0.0
    total = 0.0
    for i in range(n):
        lon1, lat1 = math.radians(ring[i][0]), math.radians(ring[i][1])
        lon2, lat2 = math.radians(ring[(i + 1) % n][0]), math.radians(ring[(i + 1) % n][1])
        total += (lon2 - lon1) * (2.0 + math.sin(lat1) + math.sin(lat2))
    return abs(total) * r * r / 2.0


def _point_in_ring(lon: float, lat: float, ring: list[list[float]]) -> bool:
    inside = False
    n = len(ring)
    j = n - 1
    for i in range(n):
        xi, yi = ring[i][0], ring[i][1]
        xj, yj = ring[j][0], ring[j][1]
        if ((yi > lat) != (yj > lat)) and (lon < (xj - xi) * (lat - yi) / ((yj - yi) or 1e-12) + xi):
            inside = not inside
        j = i
    return inside


def _point_in_geom(lon: float, lat: float, geom: dict[str, Any]) -> bool:
    gtype = geom.get("type")
    coords = geom.get("coordinates", [])
    if gtype == "Polygon" and coords:
        if not _point_in_ring(lon, lat, coords[0]):
            return False
        return not any(_point_in_ring(lon, lat, hole) for hole in coords[1:])
    if gtype == "MultiPolygon":
        for poly in coords:
            if poly and _point_in_ring(lon, lat, poly[0]) and not any(_point_in_ring(lon, lat, h) for h in poly[1:]):
                return True
    return False


def _bbox_of_ring(ring: list[list[float]]) -> tuple[float, float, float, float]:
    lons = [p[0] for p in ring]
    lats = [p[1] for p in ring]
    return min(lons), min(lats), max(lons), max(lats)


def _sample_taluka_weights(ring: list[list[float]]) -> dict[str, float]:
    """Estimate taluka overlap shares via stratified interior grid sampling."""
    fc = _load_talukas()
    features = fc.get("features", [])
    if not features:
        return {}
    min_x, min_y, max_x, max_y = _bbox_of_ring(ring)
    grid = 18
    counts: dict[str, int] = {}
    hits = 0
    for ix in range(grid):
        lon = min_x + (ix + 0.5) * (max_x - min_x) / grid
        for iy in range(grid):
            lat = min_y + (iy + 0.5) * (max_y - min_y) / grid
            if not _point_in_ring(lon, lat, ring):
                continue
            for f in features:
                if _point_in_geom(lon, lat, f["geometry"]):
                    name = f["properties"]["name"]
                    counts[name] = counts.get(name, 0) + 1
                    hits += 1
                    break
    if hits == 0:
        # Fallback to centroid
        cx = sum(p[0] for p in ring) / len(ring)
        cy = sum(p[1] for p in ring) / len(ring)
        for f in features:
            if _point_in_geom(cx, cy, f["geometry"]):
                return {f["properties"]["name"]: 1.0}
        return {}
    return {k: round(v / hits, 4) for k, v in sorted(counts.items(), key=lambda kv: -kv[1])}


def _classify_rgb_array(rgb: np.ndarray) -> tuple[np.ndarray, dict[str, Any]]:
    """
    Production spectral + spatial-texture 5-class LULC classifier for RGB satellite imagery.
    Uses Excess Green (ExG), Visible Atmospherically Resistant Index (VARI), blue-dominance
    water index, Sobel edge density for built-up fabric, and 3x3 median denoising.
    """
    arr = rgb.astype(np.float32) / 255.0
    r, g, b = arr[..., 0], arr[..., 1], arr[..., 2]
    eps = 1e-5

    lum = 0.299 * r + 0.587 * g + 0.114 * b
    mx = np.maximum(np.maximum(r, g), b)
    mn = np.minimum(np.minimum(r, g), b)
    sat = (mx - mn) / (mx + eps)

    # Spectral indices
    exg = 2.0 * g - r - b
    vari = (g - r) / (g + r - b + eps)
    ndwi_proxy = (b - r) / (b + r + eps)
    warm_soil = (r + 0.65 * g) * 0.5 - b

    # Local texture (built-up roofs/roads have higher high-frequency edge energy)
    gx = sobel(lum, axis=1)
    gy = sobel(lum, axis=0)
    edge = np.hypot(gx, gy)
    edge_local = median_filter(edge, size=5)
    edge_thr = float(np.percentile(edge_local, 72))

    # Default: Open / Barren Land (class 3)
    cls = np.full(lum.shape, 3, dtype=np.uint8)

    # Agricultural Land (class 0): true green dominance (avoids yellow/brown barren soil)
    agri_mask = (exg > 0.04) & (g > r * 1.03) | ((vari > 0.06) & (g > r * 1.04) & (g > b * 1.05))
    cls[agri_mask] = 0

    # Vegetation / Dense Canopy (class 4): darker canopy reflectance than active crops
    veg_mask = (g > r * 1.10) & (exg > 0.08) & (lum < 0.27)
    cls[veg_mask] = 4

    # Water Bodies (class 1): blue-dominant or dark cool low-red surfaces
    water_mask = (
        ((ndwi_proxy > 0.08) & (b >= g * 0.90) & (lum < 0.62))
        | ((b > r + 0.06) & (b > g * 0.98) & (lum < 0.55))
        | ((lum < 0.14) & (exg < 0.04))
    )
    cls[water_mask] = 1

    # Built-up Area (class 2): low-saturation bright/neutral surfaces or textured urban fabric
    built_mask = (
        (~water_mask)
        & (~veg_mask)
        & (exg < 0.045)
        & (
            ((sat < 0.18) & (lum > 0.34))
            | ((edge_local > max(0.18, edge_thr)) & (sat < 0.28) & (lum > 0.20) & (warm_soil < 0.28))
            | ((r > g * 1.08) & (r > b * 1.15) & (lum > 0.30) & (lum < 0.68) & (edge_local > 0.14))
        )
    )
    cls[built_mask] = 2

    # Post-processing: 3x3 median filter removes salt-and-pepper misclassifications
    cls = median_filter(cls, size=3).astype(np.uint8)

    # Ignore pure black/white border padding if image has masked margins
    valid = ~((lum < 0.005) | (sat == 0) & (lum > 0.998))
    if valid.sum() < cls.size * 0.1:
        valid = np.ones_like(cls, dtype=bool)

    veg_health = float(np.clip(np.mean(vari[valid]) * 0.5 + 0.38, 0.0, 1.0))
    meta = {
        "valid_pixels": int(valid.sum()),
        "mean_exg": round(float(np.mean(exg[valid])), 4),
        "mean_ndvi_proxy": round(veg_health, 3),
        "edge_density": round(float(np.mean(edge_local[valid] > max(0.18, edge_thr))), 3),
        "valid_mask": valid,
    }
    return cls, meta


def _classify_multispectral_tif(raw_bytes: bytes) -> tuple[np.ndarray, np.ndarray, dict[str, Any]] | None:
    """Use rasterio for true multi-band GeoTIFFs when available (B2,B3,B4,B8)."""
    if not HAS_RASTERIO:
        return None
    try:
        with rasterio.MemoryFile(raw_bytes) as mem:
            with mem.open() as src:
                if src.count < 4:
                    return None
                arr = src.read([1, 2, 3, 4]).astype(np.float32)
                b, g, r, nir = arr[0], arr[1], arr[2], arr[3]
                scale = float(np.nanpercentile(np.stack([r, g, b]), 98)) or 1.0
                rgb = np.stack([r, g, b], axis=-1)
                rgb = np.clip(rgb / scale * 255.0, 0, 255).astype(np.uint8)

                eps = 1e-6
                ndvi = (nir - r) / (nir + r + eps)
                ndwi = (g - nir) / (g + nir + eps)
                lum = (0.299 * r + 0.587 * g + 0.114 * b) / scale

                cls = np.full(ndvi.shape, 3, dtype=np.uint8)
                cls[ndvi > 0.22] = 0
                cls[ndvi > 0.45] = 4
                cls[ndwi > 0.08] = 1
                cls[(ndvi < 0.12) & (ndwi < 0.0) & (lum > 0.35)] = 2
                cls = median_filter(cls, size=3).astype(np.uint8)

                # Compute exact area if projected CRS is available
                area_km2 = None
                if src.crs and src.crs.is_projected:
                    px_w, px_h = abs(src.transform.a), abs(src.transform.e)
                    area_km2 = round((px_w * px_h * cls.size) / 1e6, 3)

                valid = np.isfinite(ndvi) & (nir + r > 0)
                return cls, rgb, {
                    "valid_pixels": int(valid.sum()),
                    "mean_exg": None,
                    "mean_ndvi_proxy": round(float(np.nanmean(ndvi[valid])), 3) if valid.any() else 0.0,
                    "edge_density": 0.0,
                    "valid_mask": valid,
                    "geotiff_area_km2": area_km2,
                    "crs": str(src.crs) if src.crs else None,
                    "mode": "multispectral_ndvi_ndwi",
                }
    except Exception:
        return None


@app.get("/api/health")
def api_health() -> dict[str, Any]:
    return {
        "status": "ok",
        "service": "solapur-lulc-api",
        "version": "2.0.0",
        "rasterio": HAS_RASTERIO,
        "earthengine": HAS_EE,
        "gee_authenticated": _gee_credentials_present(),
        "live_gee_export": GEE_EXPORT_PATH.exists(),
        "talukas_loaded": len(_load_talukas().get("features", [])),
    }


@app.get("/api/gee/status")
def api_gee_status() -> dict[str, Any]:
    authed = _gee_credentials_present()
    export_meta = None
    if GEE_EXPORT_PATH.exists():
        try:
            data = json.loads(GEE_EXPORT_PATH.read_text(encoding="utf-8"))
            export_meta = {
                "dataMode": data.get("dataMode", "LIVE_GEE"),
                "years": data.get("years", []),
                "updated": time.strftime("%Y-%m-%d %H:%M", time.localtime(GEE_EXPORT_PATH.stat().st_mtime)),
            }
        except Exception:
            export_meta = {"error": "Invalid JSON"}
    return {
        "package_installed": HAS_EE,
        "authenticated": authed,
        "export_present": GEE_EXPORT_PATH.exists(),
        "export_meta": export_meta,
        "job": _GEE_JOB,
        "setup_commands": [
            "pip install -r pipeline/requirements.txt",
            "earthengine authenticate",
            "python pipeline/gee_export_solapur.py --years 2019 2021 2023 2025",
        ],
    }


class _GeeRunRequest(BaseModel):
    project: str | None = None
    years: list[int] = Field(default_factory=lambda: [2019, 2021, 2023, 2025])


@app.post("/api/gee/run")
def api_gee_run(req: _GeeRunRequest) -> dict[str, Any]:
    if not HAS_EE:
        raise HTTPException(status_code=400, detail="earthengine-api is not installed. Run: pip install -r pipeline/requirements.txt")
    if not _gee_credentials_present():
        raise HTTPException(status_code=401, detail="Google Earth Engine is not authenticated. Run: earthengine authenticate")
    if _GEE_JOB["running"]:
        return {"started": False, "message": "Export job is already running.", "job": _GEE_JOB}

    cmd = [sys.executable, str(GEE_SCRIPT), "--years", *[str(y) for y in req.years]]
    proj = req.project or _read_dotenv_project()
    if proj:
        cmd.extend(["--project", proj])

    def worker() -> None:
        _GEE_JOB.update({"running": True, "started_at": time.time(), "finished_at": None, "returncode": None, "log": "Starting Sentinel-2 GEE export...\n"})
        try:
            proc = subprocess.run(cmd, cwd=str(GEE_SCRIPT.parent), capture_output=True, text=True, timeout=900)
            _GEE_JOB["log"] = (proc.stdout + "\n" + proc.stderr)[-4000:]
            _GEE_JOB["returncode"] = proc.returncode
        except Exception as exc:
            _GEE_JOB["log"] = f"Export error: {exc}"
            _GEE_JOB["returncode"] = -1
        finally:
            _GEE_JOB["running"] = False
            _GEE_JOB["finished_at"] = time.time()

    threading.Thread(target=worker, daemon=True).start()
    return {"started": True, "message": "Sentinel-2 export started.", "job": _GEE_JOB}


@app.post("/api/classify")
async def api_classify(
    file: UploadFile = File(...),
    area_km2: float | None = Form(default=None),
) -> dict[str, Any]:
    raw = await file.read()
    if len(raw) == 0:
        raise HTTPException(status_code=400, detail="Empty file uploaded.")
    if len(raw) > 25 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="Image exceeds 25 MB limit.")

    filename = file.filename or "upload.png"
    ext = filename.rsplit(".", 1)[-1].lower() if "." in filename else ""
    if ext not in {"png", "jpg", "jpeg", "webp", "tif", "tiff"}:
        raise HTTPException(status_code=415, detail="Unsupported format. Upload PNG, JPG, WEBP, or GeoTIFF (.tif/.tiff).")

    t0 = time.perf_counter()
    mode = "rgb_spectral_texture"
    extra: dict[str, Any] = {}

    multi = _classify_multispectral_tif(raw) if ext in {"tif", "tiff"} else None
    if multi is not None:
        cls, rgb, meta = multi
        mode = meta.pop("mode", "multispectral_ndvi_ndwi")
        extra["crs"] = meta.pop("crs", None)
        if area_km2 is None and meta.get("geotiff_area_km2"):
            area_km2 = meta["geotiff_area_km2"]
    else:
        try:
            img = Image.open(io.BytesIO(raw)).convert("RGB")
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Could not decode image: {exc}") from exc

        # Cap working dimension at 960px for crisp, sub-second production latency
        max_side = 960
        if max(img.size) > max_side:
            img.thumbnail((max_side, max_side), Image.Resampling.LANCZOS)
        rgb = np.array(img, dtype=np.uint8)
        cls, meta = _classify_rgb_array(rgb)

    valid_mask = meta.pop("valid_mask")
    total_valid = max(1, int(valid_mask.sum()))
    classes_out = []
    dominant = None
    for c in CLASS_META:
        px = int(np.sum((cls == c["code"]) & valid_mask))
        pct = round(px / total_valid * 100.0, 2)
        item = {
            "id": c["id"],
            "name": c["name"],
            "color": c["hex"],
            "pixels": px,
            "percent": pct,
            "area_km2": round((pct / 100.0) * area_km2, 3) if area_km2 and area_km2 > 0 else None,
        }
        classes_out.append(item)
        if dominant is None or pct > dominant["percent"]:
            dominant = item

    # Render classified PNG + original preview PNG
    overlay_rgb = PALETTE[cls]
    overlay_buf = io.BytesIO()
    Image.fromarray(overlay_rgb, mode="RGB").save(overlay_buf, format="PNG", optimize=True)
    overlay_b64 = base64.b64encode(overlay_buf.getvalue()).decode("ascii")

    orig_buf = io.BytesIO()
    Image.fromarray(rgb, mode="RGB").save(orig_buf, format="PNG", optimize=True)
    orig_b64 = base64.b64encode(orig_buf.getvalue()).decode("ascii")

    elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 1)
    return {
        "filename": filename,
        "mode": mode,
        "width": int(rgb.shape[1]),
        "height": int(rgb.shape[0]),
        "total_pixels": total_valid,
        "area_km2": area_km2,
        "processing_ms": elapsed_ms,
        "dominant_class": dominant["name"] if dominant else None,
        "vegetation_health_index": meta["mean_ndvi_proxy"],
        "mean_exg": meta["mean_exg"],
        "classes": classes_out,
        "original_png": f"data:image/png;base64,{orig_b64}",
        "classified_png": f"data:image/png;base64,{overlay_b64}",
        **extra,
    }


class _AoiRequest(BaseModel):
    coordinates: list[list[float]]  # [lon, lat] ring
    year: int = 2025


@app.post("/api/analyze-aoi")
def api_analyze_aoi(req: _AoiRequest) -> dict[str, Any]:
    ring = req.coordinates
    if len(ring) < 3:
        raise HTTPException(status_code=400, detail="Polygon requires at least 3 vertices.")
    area_km2 = round(_ring_area_km2(ring), 3)
    weights = _sample_taluka_weights(ring)
    return {
        "area_km2": area_km2,
        "area_ha": round(area_km2 * 100.0, 1),
        "year": req.year,
        "vertex_count": len(ring),
        "taluka_overlap": [{"name": k, "share_pct": round(v * 100.0, 1)} for k, v in weights.items()],
        "inside_solapur": bool(weights),
    }


@app.get("/api/dataset")
def api_dataset() -> JSONResponse:
    if GEE_EXPORT_PATH.exists():
        return JSONResponse(json.loads(GEE_EXPORT_PATH.read_text(encoding="utf-8")))
    return JSONResponse({"dataMode": "DEMO", "message": "No live GEE export yet; frontend uses structured 11-taluka baseline."})


# Serve web/ statically at root (single-port local/Docker production deployment)
if WEB_DIR.exists():
    app.mount("/", StaticFiles(directory=str(WEB_DIR), html=True), name="web")
