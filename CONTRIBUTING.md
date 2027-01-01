# Contributing Guide — Solapur LULC GIS (2-Person Workflow)

**Live Production App:** https://solapur-lulc-gis.vercel.app

This guide keeps our 2-person team fast, safe, and conflict-free.

---

## 1. Roles & File Ownership (avoids merge conflicts)

| Person | Primary Focus | Files Owned |
| --- | --- | --- |
| **Owner (Sandesh)** | Reviews/merges PRs, backend API, deployment | `backend/`, `pyproject.toml`, `vercel.json`, `.github/` |
| **Collaborator** | GEE exports, data accuracy, UI polish & QA | `pipeline/`, `web/data/raster/`, `web/data/solapur-data.js`, `web/` (via PR) |

If both of us need to edit the same file (e.g., `web/app.js`), send a quick message first.

---

## 2. One-Time Setup (Collaborator)

1. Accept the GitHub collaborator email invite.
2. Clone and run locally:
   ```bash
   git clone https://github.com/sandesh1234567890/solapur-lulc-gis.git
   cd solapur-lulc-gis
   pip install -r requirements.txt
   python -m uvicorn backend.app:app --host 127.0.0.1 --port 8080
   ```
3. Open **http://127.0.0.1:8080** in your browser.
4. *(Optional, only if running GEE locally)* Copy `.env.example` to `.env` and add your GCP project ID. **Never commit `.env`.**

---

## 3. Daily Workflow (Both of Us)

Never push directly to `main`. Always work on a short branch:

```bash
# 1. Start from the latest main
git checkout main
git pull origin main

# 2. Create a branch for your task
git checkout -b feat/short-description

# 3. Make changes and check locally
node --check web/app.js
python -m py_compile backend/app.py

# 4. Commit and push your branch
git add .
git commit -m "Clear short summary of what changed"
git push -u origin feat/short-description
```

5. Open a **Pull Request (PR)** on GitHub into `main`.
   - Wait for the green **CI** check (runs syntax, JSON/GeoJSON, and API smoke tests automatically).
   - If Vercel is connected, check the auto-generated **Preview URL**.
6. Review → **Merge pull request** → delete the branch.
7. Before starting the next task, run `git checkout main && git pull origin main`.

---

## 4. Current Priority Tasks

1. **Export 4 GEE Raster PNGs** — run `pipeline/solapur_gee_code_editor.js` and save `lulc-2019.png`, `lulc-2021.png`, `lulc-2023.png`, `lulc-2025.png` into `web/data/raster/`.
2. **Real Per-Taluka GEE Numbers** — replace proportionally disaggregated taluka splits in `web/data/solapur-data.js` with `reduceRegions()` output for all 11 talukas.
3. **Improve Random Forest Accuracy** — lift 2025 holdout OA from `64.66%` (`κ 0.558`, 133 pts) to `>= 80%` using Kharif/Rabi composites, NDBI/EVI/NDWI, and balanced samples.
4. **Live QA** — verify mobile & desktop scroll protection, Swipe Compare, Draw-to-Analyze, Upload Classifier, and PDF Export on `https://solapur-lulc-gis.vercel.app`.

---

## 5. Rules

- **Never commit:** `.env`, API keys, GCP credentials, or raw files larger than 50 MB.
- **Keep project isolated:** no unrelated files in this repository.
- **Honest metrics:** only replace `LIVE GEE` numbers with real verified exports.

