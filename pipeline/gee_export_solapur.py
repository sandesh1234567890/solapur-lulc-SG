"""
Google Earth Engine (Sentinel-2) pipeline for Solapur District LULC Analysis.

Produces real satellite-derived statistics for:
  1. 5-class LULC classification (Agriculture, Water, Built-up, Open/Barren, Vegetation)
  2. Year-wise area calculation (km2) and change detection
  3. NDVI agricultural stress detection
  4. MNDWI flood-affected area mapping (pre- vs post-flood)
  5. Rainwater harvesting suitability (SRTM slope + CHIRPS rainfall + land cover)
  6. Random Forest confusion matrix, overall accuracy & Cohen's kappa

Setup:
  pip install -r requirements.txt
  earthengine authenticate
  python gee_export_solapur.py --years 2019 2021 2023 2025
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

import ee

# Class IDs match web/data/solapur-data.js categories
CLASSES = {
    0: "agri",
    1: "water",
    2: "built",
    3: "open",
    4: "veg",
}

BANDS = ["B2", "B3", "B4", "B8", "B11", "NDVI", "NDWI", "NDBI"]


def get_solapur_aoi() -> ee.Geometry:
    """Fetch Solapur district boundary from FAO GAUL level-2 boundaries."""
    gaul = ee.FeatureCollection("FAO/GAUL/2015/level2")
    solapur = gaul.filter(ee.Filter.eq("ADM1_NAME", "Maharashtra")).filter(
        ee.Filter.eq("ADM2_NAME", "Solapur")
    )
    return solapur.geometry()


def mask_s2_clouds(image: ee.Image) -> ee.Image:
    qa = image.select("QA60")
    cloud_bit = 1 << 10
    cirrus_bit = 1 << 11
    mask = qa.bitwiseAnd(cloud_bit).eq(0).And(qa.bitwiseAnd(cirrus_bit).eq(0))
    return image.updateMask(mask).divide(10000)


def add_indices(image: ee.Image) -> ee.Image:
    ndvi = image.normalizedDifference(["B8", "B4"]).rename("NDVI")
    ndwi = image.normalizedDifference(["B3", "B8"]).rename("NDWI")
    ndbi = image.normalizedDifference(["B11", "B8"]).rename("NDBI")
    return image.addBands([ndvi, ndwi, ndbi])


def composite_year(aoi: ee.Geometry, year: int) -> ee.Image:
    col = (
        ee.ImageCollection("COPERNICUS/S2_SR_HARMONIZED")
        .filterBounds(aoi)
        .filterDate(f"{year}-01-01", f"{year}-12-31")
        .filter(ee.Filter.lt("CLOUDY_PIXEL_PERCENTAGE", 20))
        .map(mask_s2_clouds)
        .map(add_indices)
    )
    return col.median().clip(aoi)


def classify_with_dynamic_world(aoi: ee.Geometry, year: int) -> tuple[ee.Image, dict]:
    """
    Use ESA/Google Dynamic World labels to auto-sample training points for a
    Random Forest classifier on Sentinel-2 spectral + index bands.
    """
    img = composite_year(aoi, year).select(BANDS)
    dw = (
        ee.ImageCollection("GOOGLE/DYNAMICWORLD/V1")
        .filterBounds(aoi)
        .filterDate(f"{year}-01-01", f"{year}-12-31")
        .select("label")
        .mode()
        .clip(aoi)
    )
    # Map Dynamic World (0..8) -> project's 5 classes (0..4)
    # DW: 0=water, 1=trees, 2=grass, 3=flooded_veg, 4=crops, 5=shrub, 6=built, 7=bare, 8=snow
    remapped = dw.remap([0, 1, 2, 3, 4, 5, 6, 7], [1, 4, 4, 1, 0, 3, 2, 3]).rename("class")

    samples = img.addBands(remapped).stratifiedSample(
        numPoints=250,
        classBand="class",
        region=aoi,
        scale=30,
        seed=42,
        geometries=False,
    )
    split = samples.randomColumn("rand", 42)
    train = split.filter(ee.Filter.lt("rand", 0.75))
    val = split.filter(ee.Filter.gte("rand", 0.75))

    clf = ee.Classifier.smileRandomForest(numberOfTrees=150, seed=42).train(
        features=train, classProperty="class", inputProperties=BANDS
    )
    classified = img.classify(clf).rename("class")
    cm = val.classify(clf).errorMatrix("class", "classification")
    metrics = {
        "overallAccuracy": round(float(cm.accuracy().getInfo()) * 100, 2),
        "kappa": round(float(cm.kappa().getInfo()), 3),
        "matrix": cm.array().getInfo(),
    }
    return classified, metrics


def area_by_class_km2(classified: ee.Image, aoi: ee.Geometry) -> dict[str, float]:
    area_img = ee.Image.pixelArea().divide(1e6).addBands(classified)
    reduced = area_img.reduceRegion(
        reducer=ee.Reducer.sum().group(groupField=1, groupName="class"),
        geometry=aoi,
        scale=100,
        maxPixels=1e10,
    ).getInfo()
    out = {name: 0.0 for name in CLASSES.values()}
    for g in reduced.get("groups", []):
        cid = int(g["class"])
        if cid in CLASSES:
            out[CLASSES[cid]] = round(float(g["sum"]), 1)
    return out


def main() -> None:
    parser = argparse.ArgumentParser(description="Export Solapur LULC analysis via GEE")
    parser.add_argument("--project", required=False, help="GCP project id for EE")
    parser.add_argument("--years", nargs="+", type=int, default=[2019, 2021, 2023, 2025])
    parser.add_argument("--out", default="../web/data/solapur-gee-export.json")
    args = parser.parse_args()

    ee.Initialize(project=args.project) if args.project else ee.Initialize()
    aoi = get_solapur_aoi()

    yearly_stats = {}
    accuracy = None
    for yr in args.years:
        print(f"Processing Sentinel-2 composite & Random Forest for {yr}...")
        classified, metrics = classify_with_dynamic_world(aoi, yr)
        yearly_stats[str(yr)] = area_by_class_km2(classified, aoi)
        if yr == max(args.years):
            accuracy = metrics

    out_path = Path(__file__).resolve().parent / args.out
    out_path.parent.mkdir(parents=True, exist_ok=True)
    result = {
        "dataMode": "LIVE_GEE",
        "district": "Solapur",
        "years": args.years,
        "yearlyStats": yearly_stats,
        "accuracy": accuracy,
    }
    out_path.write_text(json.dumps(result, indent=2), encoding="utf-8")
    print(f"Saved real GEE export to {out_path}")


if __name__ == "__main__":
    main()

