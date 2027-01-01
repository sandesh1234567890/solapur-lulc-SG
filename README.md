# Solapur District — Land Use & Land Cover (LULC) Analysis

Standalone geospatial web platform and Google Earth Engine (Sentinel-2 / Dynamic World / Sentinel-1 SAR) pipeline for **Solapur District (Maharashtra, DT-526, 11 talukas, 14,913.6 km²)**.

## Key Features
1. **Official 11-taluka map** — Census 2011 / LGD boundaries with click-to-drill-down filtering, Satellite / Light GIS / Street basemaps, and optional real Sentinel-2 raster PNG overlay (`web/data/raster/lulc-YEAR.png`).
2. **Swipe Compare & Draw-to-Analyze** — Side-by-side year comparison slider (touch-safe) and polygon/rectangle drawing (`POST /api/analyze-aoi`) returning geodesic area and taluka overlap.
3. **5-class LULC classification** — Agricultural Land (`#22c55e`), Water Bodies (`#3b82f6`), Built-up Area (`#ef4444`), Open / Barren Land (`#eab308`), and Vegetation (`#15803d`).
4. **Area charts, change detection & smart alerts** — Multi-year trends (2019–2025), delta tables, severity-filtered alerts with map zoom, CSV export, and A4 PDF print report.
5. **Hazard & resource maps** — Rainwater Harvesting Suitability, Agricultural Stress (NDVI), and Bhima/Sina Flood Mapping.
6. **Live satellite image classifier** — Upload PNG/JPG/WEBP/GeoTIFF to `POST /api/classify` for spectral-index + Sobel texture 5-class classification (multi-band GeoTIFF NDVI/NDWI supported when `rasterio` is installed).
7. **Live GEE validation metrics** — Loaded from `web/data/solapur-gee-export.json` (`LIVE GEE`: 2025 Random Forest OA `64.66%`, κ `0.558`, 133 holdout pts). Per-taluka splits are disaggregated proportionally from district totals until a per-taluka GEE export is run.
8. **Responsive desktop/tablet/mobile UX** — Slide-out mobile navigation drawer, sticky first column on narrow tables, touch-friendly controls, and **smart map scroll protection** (plain wheel/single-finger scroll passes through; click/tap map or hold `Ctrl` + scroll to zoom).

## Run Locally
Double-click `Start-Solapur-LULC.cmd`, or run:

```powershell
cd C:\Users\sande\.gemini\antigravity\scratch\solapur-lulc
pip install -r requirements.txt
python -m uvicorn backend.app:app --host 127.0.0.1 --port 8080
```
Open `http://127.0.0.1:8080/`.

## Deploy

### Option 1: Render (free tier, Blueprint ready)
1. Push this folder to a GitHub repository.
2. In Render Dashboard → **New +** → **Blueprint** → select the repo.
3. Render automatically detects `render.yaml` and `Dockerfile`, builds the container, and checks `/api/health`.

### Option 2: Google Cloud Run
```powershell
gcloud auth login
gcloud config set project YOUR_GCP_PROJECT_ID
cd C:\Users\sande\.gemini\antigravity\scratch\solapur-lulc
gcloud run deploy solapur-lulc-gis --source . --region asia-south1 --allow-unauthenticated
```

### Option 3: Local Docker
```powershell
docker build -t solapur-lulc-gis .
docker run --rm -p 8080:8080 solapur-lulc-gis
```

## Contributing (2-Person Workflow)
See [CONTRIBUTING.md](./CONTRIBUTING.md) for the branch/PR workflow, file ownership split, and priority tasks.

## Run Real Sentinel-2 / GEE Pipeline
Use `pipeline/solapur_gee_code_editor.js` in the [GEE Code Editor](https://code.earthengine.google.com/), or run locally after authenticating:

```powershell
cd pipeline
pip install -r requirements.txt
earthengine authenticate
python gee_export_solapur.py --years 2019 2021 2023 2025
```
