// =========================================================================
// Solapur District — REAL Sentinel-2 LULC Export (Memory-Safe GEE JS)
// Paste into https://code.earthengine.google.com/ and click Run.
// Uses Jan–Apr dry-season composites (consistent across years, 4x faster,
// cloud-free) + tileScale: 16 to avoid User Memory Limit Exceeded.
// =========================================================================

var YEARS = [2019, 2021, 2023, 2025];
var BANDS = ['B2', 'B3', 'B4', 'B8', 'B11', 'NDVI', 'NDWI', 'NDBI'];
var PALETTE = ['#22c55e', '#3b82f6', '#ef4444', '#eab308', '#15803d'];
// 0=Agricultural Land (Green), 1=Water Bodies (Blue), 2=Built-up Area (Red),
// 3=Open/Barren Land (Yellow), 4=Vegetation (Dark Green)

var solapur = ee.FeatureCollection('FAO/GAUL/2015/level2')
  .filter(ee.Filter.eq('ADM1_NAME', 'Maharashtra'))
  .filter(ee.Filter.eq('ADM2_NAME', 'Solapur'));
var aoi = solapur.geometry();

Map.centerObject(aoi, 9);
Map.addLayer(solapur.style({color: '0f172a', fillColor: '00000000', width: 2}), {}, 'Solapur Boundary');

// Fast, memory-safe area calculation per class from Dynamic World (Sentinel-2 10m AI labels)
function dwYearStats(year) {
  var dw = ee.ImageCollection('GOOGLE/DYNAMICWORLD/V1')
    .filterBounds(aoi)
    .filterDate(year + '-01-01', year + '-04-30')
    .select('label')
    .mode()
    .clip(aoi);

  // DW: 0=water,1=trees,2=grass,3=flooded_veg,4=crops,5=shrub,6=built,7=bare
  var cls = dw.remap([0, 1, 2, 3, 4, 5, 6, 7], [1, 4, 4, 1, 0, 3, 2, 3]).rename('class');

  var areaImg = ee.Image.pixelArea().divide(1e6).addBands(cls);
  var stats = areaImg.reduceRegion({
    reducer: ee.Reducer.sum().group({groupField: 1, groupName: 'class'}),
    geometry: aoi,
    scale: 250,
    maxPixels: 1e10,
    tileScale: 16,
    bestEffort: true
  });
  print(year + ' Area km2 (0=Agri,1=Water,2=Built,3=Open,4=Veg):', stats);
  Map.addLayer(cls, {min: 0, max: 4, palette: PALETTE}, 'LULC ' + year, year === 2025);
  var thumbUrl = cls.visualize({min: 0, max: 4, palette: PALETTE}).getThumbURL({
    region: aoi.bounds(),
    dimensions: 1400,
    format: 'png'
  });
  print(year + ' Raster PNG URL (save as web/data/raster/lulc-' + year + '.png):', thumbUrl);
  return {cls: cls, dw: dw};
}

YEARS.forEach(dwYearStats);

// --- Random Forest Validation on 2025 Sentinel-2 L2A (dry season Jan–Apr) ---
function maskS2(img) {
  var qa = img.select('QA60');
  var mask = qa.bitwiseAnd(1 << 10).eq(0).and(qa.bitwiseAnd(1 << 11).eq(0));
  return img.updateMask(mask).divide(10000);
}
function addIndices(img) {
  return img.addBands([
    img.normalizedDifference(['B8', 'B4']).rename('NDVI'),
    img.normalizedDifference(['B3', 'B8']).rename('NDWI'),
    img.normalizedDifference(['B11', 'B8']).rename('NDBI')
  ]);
}

var s2_2025 = ee.ImageCollection('COPERNICUS/S2_SR_HARMONIZED')
  .filterBounds(aoi)
  .filterDate('2025-01-01', '2025-04-30')
  .filter(ee.Filter.lt('CLOUDY_PIXEL_PERCENTAGE', 15))
  .map(maskS2)
  .map(addIndices)
  .median()
  .select(BANDS)
  .clip(aoi);

var ref2025 = ee.ImageCollection('GOOGLE/DYNAMICWORLD/V1')
  .filterBounds(aoi)
  .filterDate('2025-01-01', '2025-04-30')
  .select('label')
  .mode()
  .remap([0, 1, 2, 3, 4, 5, 6, 7], [1, 4, 4, 1, 0, 3, 2, 3])
  .rename('class')
  .clip(aoi);

var samples = s2_2025.addBands(ref2025).stratifiedSample({
  numPoints: 100,
  classBand: 'class',
  region: aoi,
  scale: 100,
  seed: 42,
  tileScale: 16
});
var split = samples.randomColumn('r', 42);
var train = split.filter(ee.Filter.lt('r', 0.75));
var val   = split.filter(ee.Filter.gte('r', 0.75));

var clf = ee.Classifier.smileRandomForest({numberOfTrees: 60, seed: 42}).train({
  features: train, classProperty: 'class', inputProperties: BANDS
});
var cm = val.classify(clf).errorMatrix('class', 'classification');
print('=== 2025 Random Forest Validation ===');
print('Overall Accuracy (%):', cm.accuracy().multiply(100));
print('Kappa:', cm.kappa());
print('Confusion Matrix:', cm.array());

// --- Mean NDVI 2025 across Solapur ---
var meanNdvi = s2_2025.select('NDVI').reduceRegion({
  reducer: ee.Reducer.mean(),
  geometry: aoi,
  scale: 250,
  maxPixels: 1e10,
  tileScale: 16,
  bestEffort: true
});
print('2025 Mean NDVI (Solapur):', meanNdvi);

// --- Sentinel-1 SAR Flood Check (Sept vs Oct 2024, cloud-proof radar) ---
var s1Before = ee.ImageCollection('COPERNICUS/S1_GRD')
  .filterBounds(aoi).filterDate('2024-09-01', '2024-09-15')
  .filter(ee.Filter.listContains('transmitterReceiverPolarisation', 'VH'))
  .select('VH').median().clip(aoi);
var s1After = ee.ImageCollection('COPERNICUS/S1_GRD')
  .filterBounds(aoi).filterDate('2024-09-25', '2024-10-15')
  .filter(ee.Filter.listContains('transmitterReceiverPolarisation', 'VH'))
  .select('VH').median().clip(aoi);
var floodMask = s1Before.gt(-18).and(s1After.lt(-21)).selfMask();
Map.addLayer(floodMask, {palette: ['#0284c7']}, 'SAR Flood Extent (2024)', false);

var floodArea = floodMask.multiply(ee.Image.pixelArea()).divide(1e6).reduceRegion({
  reducer: ee.Reducer.sum(),
  geometry: aoi,
  scale: 250,
  maxPixels: 1e10,
  tileScale: 16,
  bestEffort: true
});
print('SAR Flood Affected Area (km2):', floodArea);
print('Exact WGS84 Raster Bounds ([[S,W],[N,E]]):', aoi.bounds().coordinates());
