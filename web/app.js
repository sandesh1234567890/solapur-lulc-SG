(() => {
  const D = window.SOLAPUR_DATA;
  const catById = Object.fromEntries(D.categories.map((c) => [c.id, c]));

  let activeYear = D.years[D.years.length - 1];
  let activeTaluka = "ALL"; // "ALL" or exact sdtname (e.g. "Pandharpur")
  let showFill = true;
  let showRaster = false;
  let showAlerts = false;
  let rasterOverlay = null;
  let swipeActive = false;
  let swipePct = 50;
  let swipeLeftYear = D.years[0];
  let swipeRightYear = D.years[D.years.length - 1];
  let floodMode = "after";

  let talukasGeoJSON = null;
  let apiOnline = false;
  let lastClassifyResult = null;
  let selectedUploadFile = null;
  let lastAoiResult = null;

  const VIEW_META = {
    map:      ["Land Use & Land Cover Map", "Official Census 2011 / LGD 11-taluka boundaries · Swipe compare · Draw-to-Analyze"],
    charts:   ["Area & Percentage Charts", "District or single-taluka area distribution and 11-taluka classification matrix"],
    compare:  ["Year-wise Change Detection", "Multi-year comparison and net land cover deltas across 2019–2025"],
    alerts:   ["Smart Change Alerts", "Detected declines in agriculture, water bodies, vegetation and rapid built-up growth"],
    rwh:      ["Rainwater Harvesting Suitability", "Soil, annual rainfall and slope weighted suitability across all 11 talukas"],
    ndvi:     ["Agricultural Stress (NDVI)", "Mean NDVI vegetation health ranking highlighting drought-sensitive talukas"],
    flood:    ["Flood-Affected Area Mapping", "Bhima & Sina river basin pre-flood vs post-flood inundation comparison"],
    upload:   ["Upload & Classify Satellite Image", "Live Python FastAPI spectral/texture 5-class classifier (PNG/JPG/GeoTIFF)"],
    gee:      ["Sentinel-2 / Google Earth Engine", "Live GEE authentication diagnostics and automated multi-year export trigger"],
    accuracy: ["Model Accuracy & Validation", "Confusion matrix, overall accuracy, Cohen's kappa, and per-class F1 scores"]
  };

  // --- Formatting & Statistics Helpers ---
  const fmt = (n, d = 1) => Number(n).toLocaleString("en-IN", { minimumFractionDigits: d, maximumFractionDigits: d });
  const fmtInt = (n) => Number(n).toLocaleString("en-IN", { maximumFractionDigits: 0 });
  const signed = (n, unit = "") => `${n >= 0 ? "+" : ""}${fmt(n)}${unit}`;

  function getStats(year = activeYear, taluka = activeTaluka) {
    if (taluka === "ALL") return { stats: D.districtYearly[year], area: D.meta.totalAreaKm2, label: "All 11 Talukas" };
    return { stats: D.talukaYearly[taluka][year], area: D.talukaMeta[taluka].area, label: taluka };
  }

  function dominantCat(stats) {
    let best = D.categories[0];
    for (const c of D.categories) if (stats[c.id] > stats[best.id]) best = c;
    return best;
  }

  // Color representing urbanization/change intensity for swipe view so L vs R differences pop clearly
  function swipeColorFor(name, year) {
    const st = D.talukaYearly[name][year];
    const builtPct = (st.built / D.talukaMeta[name].area) * 100;
    const agriPct = (st.agri / D.talukaMeta[name].area) * 100;
    const waterPct = (st.water / D.talukaMeta[name].area) * 100;
    if (builtPct >= 10) return "#ef4444";
    if (waterPct >= 7.5) return "#3b82f6";
    if (agriPct >= 58) return "#22c55e";
    if (agriPct >= 48) return "#15803d";
    return "#eab308";
  }

  function createBaseLayers() {
    return {
      sat: L.tileLayer(
        "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
        { attribution: "Tiles © Esri World Imagery", maxZoom: 18 }
      ),
      light: L.tileLayer(
        "https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png",
        { attribution: "© OpenStreetMap © CARTO", maxZoom: 19 }
      ),
      osm: L.tileLayer(
        "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
        { attribution: "© OpenStreetMap contributors", maxZoom: 18 }
      )
    };
  }

  function ringAreaKm2(ring) {
    const R = 6371.0088;
    if (!ring || ring.length < 3) return 0;
    let sum = 0;
    for (let i = 0; i < ring.length; i++) {
      const [lon1, lat1] = ring[i].map((v) => (v * Math.PI) / 180);
      const [lon2, lat2] = ring[(i + 1) % ring.length].map((v) => (v * Math.PI) / 180);
      sum += (lon2 - lon1) * (2 + Math.sin(lat1) + Math.sin(lat2));
    }
    return Math.abs(sum) * R * R / 2;
  }

  // --- Populate Selectors ---
  const talukaSelect = document.getElementById("taluka-filter");
  const yearSelect = document.getElementById("year-select");
  const cmpFrom = document.getElementById("cmp-from");
  const cmpTo = document.getElementById("cmp-to");
  const swipeLeftSel = document.getElementById("swipe-left-year");
  const swipeRightSel = document.getElementById("swipe-right-year");

  Object.keys(D.talukaMeta).sort().forEach((name) => {
    talukaSelect.add(new Option(`${name} (${fmt(D.talukaMeta[name].area)} km²)`, name));
  });
  D.years.forEach((y) => {
    yearSelect.add(new Option(y, y));
    cmpFrom.add(new Option(y, y));
    cmpTo.add(new Option(y, y));
    swipeLeftSel.add(new Option(y, y));
    swipeRightSel.add(new Option(y, y));
  });
  yearSelect.value = activeYear;
  cmpFrom.value = D.years[0];
  cmpTo.value = D.years[D.years.length - 1];
  swipeLeftSel.value = swipeLeftYear;
  swipeRightSel.value = swipeRightYear;

  // --- Smart Map Scroll & Touch Guard (prevents scroll-trapping over Leaflet maps) ---
  const isCoarsePointer = () => window.matchMedia && window.matchMedia("(pointer: coarse)").matches;
  const smartMapControllers = [];

  function attachSmartMapScroll(map, shellId) {
    const shell = document.getElementById(shellId);
    if (!shell || !map) return null;

    map.scrollWheelZoom.disable();

    const hint = document.createElement("div");
    hint.className = "map-zoom-hint";
    hint.textContent = isCoarsePointer()
      ? "Tap map or 'Pan / Zoom' to move map"
      : "Click map or hold Ctrl + scroll to zoom";
    shell.appendChild(hint);

    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "map-interact-btn";
    toggleBtn.setAttribute("aria-pressed", "false");
    shell.appendChild(toggleBtn);

    let active = false;
    let hintTimer = null;

    const showHint = (msg) => {
      if (msg) hint.textContent = msg;
      hint.classList.add("visible");
      clearTimeout(hintTimer);
      hintTimer = setTimeout(() => hint.classList.remove("visible"), 1600);
    };

    const syncUi = () => {
      const touchMode = isCoarsePointer();
      shell.classList.toggle("map-active", active);
      shell.classList.toggle("touch-locked", touchMode && !active);
      toggleBtn.classList.toggle("active", active);
      toggleBtn.setAttribute("aria-pressed", String(active));
      toggleBtn.textContent = active ? "Lock Map (Scroll)" : (touchMode ? "Pan / Zoom" : "Zoom Unlocked");
      toggleBtn.style.display = touchMode || active ? "inline-flex" : "none";
      if (active) {
        map.scrollWheelZoom.enable();
        map.dragging.enable();
        if (map.tap) map.tap.enable();
      } else {
        map.scrollWheelZoom.disable();
        if (touchMode) {
          map.dragging.disable();
          if (map.tap) map.tap.disable();
        } else {
          map.dragging.enable();
        }
      }
    };

    const setActive = (next) => {
      if (active === next) return;
      active = next;
      syncUi();
      if (active) hint.classList.remove("visible");
    };

    toggleBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      setActive(!active);
    });

    shell.addEventListener("click", (e) => {
      if (e.target === toggleBtn) return;
      if (!active) setActive(true);
    });

    shell.addEventListener("mouseleave", () => {
      if (!isCoarsePointer() && active) setActive(false);
    });

    // Desktop: Ctrl/Meta + wheel zooms map directly; plain wheel scrolls the page smoothly
    shell.addEventListener("wheel", (e) => {
      if (active) return;
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const delta = e.deltaY < 0 ? 1 : -1;
        const nextZoom = Math.max(map.getMinZoom(), Math.min(map.getMaxZoom(), map.getZoom() + delta));
        const pt = map.mouseEventToContainerPoint(e);
        const target = map.containerPointToLatLng(pt);
        map.setZoomAround(target, nextZoom);
      } else {
        showHint("Click map or hold Ctrl + scroll to zoom");
      }
    }, { passive: false });

    // Unlock automatically while user draws an AOI polygon/rectangle
    map.on("draw:drawstart", () => setActive(true));

    document.addEventListener("click", (e) => {
      if (active && !shell.contains(e.target)) setActive(false);
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && active) setActive(false);
    });

    syncUi();
    const ctrl = { setActive, syncUi, showHint };
    smartMapControllers.push(ctrl);
    return ctrl;
  }

  // --- Main Map Setup ---
  const mainBases = createBaseLayers();
  const mainMap = L.map("main-map", {
    center: D.meta.center,
    zoom: D.meta.zoom,
    layers: [mainBases.sat],
    scrollWheelZoom: false,
    preferCanvas: false // SVG panes enable exact CSS clip-path swipe comparison
  });
  L.control.scale({ metric: true, imperial: false, position: "bottomleft" }).addTo(mainMap);
  const mainMapCtrl = attachSmartMapScroll(mainMap, "main-map-shell");

  // Separate panes for true interactive Swipe Compare
  mainMap.createPane("swipeLeftPane");
  mainMap.createPane("swipeRightPane");
  mainMap.getPane("swipeLeftPane").style.zIndex = 360;
  mainMap.getPane("swipeRightPane").style.zIndex = 361;

  const talukaLayer = L.layerGroup().addTo(mainMap);
  const swipeLeftLayer = L.layerGroup().addTo(mainMap);
  const swipeRightLayer = L.layerGroup().addTo(mainMap);
  const alertLayer = L.layerGroup();
  const drawnItems = new L.FeatureGroup().addTo(mainMap);
  const layerByTaluka = {};

  // Draw-to-Analyze (Leaflet.draw)
  const drawControl = new L.Control.Draw({
    position: "topleft",
    draw: {
      polyline: false,
      circle: false,
      circlemarker: false,
      marker: false,
      polygon: { allowIntersection: false, showArea: true, shapeOptions: { color: "#0284c7", weight: 2, fillOpacity: 0.18 } },
      rectangle: { shapeOptions: { color: "#0284c7", weight: 2, fillOpacity: 0.18 } }
    },
    edit: { featureGroup: drawnItems, remove: true }
  });
  mainMap.addControl(drawControl);

  mainMap.on(L.Draw.Event.CREATED, async (e) => {
    drawnItems.clearLayers();
    drawnItems.addLayer(e.layer);
    const gj = e.layer.toGeoJSON();
    const ring = gj.geometry.coordinates[0];
    await analyzeDrawnAOI(ring);
  });
  mainMap.on(L.Draw.Event.DELETED, () => {
    lastAoiResult = null;
    document.getElementById("aoi-panel").style.display = "none";
  });

  async function analyzeDrawnAOI(ring) {
    const panel = document.getElementById("aoi-panel");
    const body = document.getElementById("aoi-body");
    panel.style.display = "flex";
    body.innerHTML = `<div class="callout">Calculating geodesic area and taluka intersection...</div>`;

    let result = null;
    try {
      const res = await fetch("/api/analyze-aoi", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ coordinates: ring, year: activeYear })
      });
      if (res.ok) result = await res.json();
    } catch {}

    if (!result) {
      const a = Number(ringAreaKm2(ring).toFixed(3));
      result = {
        area_km2: a,
        area_ha: Number((a * 100).toFixed(1)),
        year: activeYear,
        vertex_count: ring.length,
        taluka_overlap: activeTaluka !== "ALL" ? [{ name: activeTaluka, share_pct: 100 }] : [{ name: "Solapur District (avg)", share_pct: 100 }],
        inside_solapur: true
      };
    }

    // Compute weighted LULC estimate from overlapping talukas
    const est = { agri: 0, water: 0, built: 0, open: 0, veg: 0 };
    const weights = result.taluka_overlap.length ? result.taluka_overlap : [];
    if (weights.length && D.talukaYearly[weights[0].name]) {
      weights.forEach((w) => {
        const tm = D.talukaMeta[w.name];
        const ts = D.talukaYearly[w.name][activeYear];
        const frac = w.share_pct / 100;
        D.categories.forEach((c) => {
          est[c.id] += (ts[c.id] / tm.area) * result.area_km2 * frac;
        });
      });
    } else {
      const ds = D.districtYearly[activeYear];
      D.categories.forEach((c) => {
        est[c.id] = (ds[c.id] / D.meta.totalAreaKm2) * result.area_km2;
      });
    }

    lastAoiResult = { ...result, classes: est };

    body.innerHTML = `
      <div class="list">
        <div class="list-row"><span>Geodesic Area</span><span class="r"><strong>${fmt(result.area_km2, 2)} km²</strong> (${fmt(result.area_ha, 0)} ha)</span></div>
        <div class="list-row"><span>Vertices</span><span class="r">${result.vertex_count}</span></div>
        <div class="list-row"><span>Overlap</span><span class="r">${weights.map((w) => `${w.name} ${w.share_pct}%`).join(", ") || "Outside Solapur"}</span></div>
      </div>
      <div class="list">
        ${D.categories.map((c) => {
          const v = est[c.id];
          const p = result.area_km2 > 0 ? (v / result.area_km2) * 100 : 0;
          return `<div class="list-row"><span class="l"><span class="swatch" style="background:${c.color}"></span>${c.name}</span><span class="r">${fmt(v, 2)} km² (${p.toFixed(1)}%)</span></div>`;
        }).join("")}
      </div>
      <button class="btn sm" id="btn-export-aoi-csv">Export AOI CSV</button>
    `;
    document.getElementById("btn-export-aoi-csv")?.addEventListener("click", () => {
      const rows = [["Category", "Est Area (km2)", "Share (%)"]];
      D.categories.forEach((c) => {
        const v = est[c.id];
        const p = result.area_km2 > 0 ? (v / result.area_km2) * 100 : 0;
        rows.push([c.name, v.toFixed(3), p.toFixed(2)]);
      });
      downloadCSV(rows, "solapur-aoi-analysis.csv");
    });
  }

  document.getElementById("btn-clear-aoi").addEventListener("click", () => {
    drawnItems.clearLayers();
    lastAoiResult = null;
    document.getElementById("aoi-panel").style.display = "none";
  });

  // Live cursor coordinate & zoom bar
  const coordBar = document.getElementById("coord-readout");
  function updateCoordBar(lat = D.meta.center[0], lon = D.meta.center[1]) {
    coordBar.textContent = `LAT ${lat.toFixed(4)}° N · LON ${lon.toFixed(4)}° E · ZOOM ${mainMap.getZoom()}`;
  }
  mainMap.on("mousemove", (e) => updateCoordBar(e.latlng.lat, e.latlng.lng));
  mainMap.on("zoomend", () => updateCoordBar(mainMap.getCenter().lat, mainMap.getCenter().lng));

  // Swipe Clip Calculation (real pixel clip in container coordinates)
  function applySwipeClip() {
    const ui = document.getElementById("swipe-ui");
    ui.classList.toggle("active", swipeActive);
    document.getElementById("swipe-controls-panel").style.display = swipeActive ? "flex" : "none";

    const leftPane = mainMap.getPane("swipeLeftPane");
    const rightPane = mainMap.getPane("swipeRightPane");
    if (!swipeActive) {
      leftPane.style.clipPath = "";
      rightPane.style.clipPath = "";
      return;
    }
    const size = mainMap.getSize();
    const x = Math.round((swipePct / 100) * size.x);
    const origin = mainMap.containerPointToLayerPoint([0, 0]);
    const splitX = origin.x + x;

    document.getElementById("swipe-divider").style.left = `${swipePct}%`;
    document.getElementById("swipe-label-left").textContent = `${swipeLeftYear}`;
    document.getElementById("swipe-label-right").textContent = `${swipeRightYear}`;

    // Convert container split X to inset values relative to pane transform
    leftPane.style.clipPath = `polygon(${origin.x}px ${origin.y}px, ${splitX}px ${origin.y}px, ${splitX}px ${origin.y + size.y}px, ${origin.x}px ${origin.y + size.y}px)`;
    rightPane.style.clipPath = `polygon(${splitX}px ${origin.y}px, ${origin.x + size.x}px ${origin.y}px, ${origin.x + size.x}px ${origin.y + size.y}px, ${splitX}px ${origin.y + size.y}px)`;
  }
  mainMap.on("move zoom resize", applySwipeClip);

  // Dragging swipe handle
  const swipeHandle = document.getElementById("swipe-handle");
  const mapShell = document.getElementById("main-map-shell");
  let draggingSwipe = false;
  swipeHandle.addEventListener("pointerdown", (e) => { draggingSwipe = true; e.stopPropagation(); e.preventDefault(); swipeHandle.setPointerCapture(e.pointerId); });
  window.addEventListener("pointermove", (e) => {
    if (!draggingSwipe) return;
    const rect = mapShell.getBoundingClientRect();
    swipePct = Math.max(4, Math.min(96, ((e.clientX - rect.left) / rect.width) * 100));
    applySwipeClip();
  });
  window.addEventListener("pointerup", () => { draggingSwipe = false; });

  // --- Render Main Taluka Layers ---
  function renderMainMap() {
    talukaLayer.clearLayers();
    swipeLeftLayer.clearLayers();
    swipeRightLayer.clearLayers();
    alertLayer.clearLayers();
    Object.keys(layerByTaluka).forEach((k) => delete layerByTaluka[k]);

    if (talukasGeoJSON) {
      if (swipeActive) {
        L.geoJSON(talukasGeoJSON, {
          pane: "swipeLeftPane",
          style: (f) => {
            const name = f.properties.name;
            const col = swipeColorFor(name, swipeLeftYear);
            const selected = activeTaluka === "ALL" || activeTaluka === name;
            return { color: "#ffffff", weight: selected ? 1.5 : 0.7, fillColor: col, fillOpacity: selected ? 0.52 : 0.14 };
          },
          onEachFeature: (f, layer) => {
            const n = f.properties.name;
            const st = D.talukaYearly[n][swipeLeftYear];
            const bPct = ((st.built / D.talukaMeta[n].area) * 100).toFixed(1);
            layer.bindTooltip(`<strong>${n} (${swipeLeftYear})</strong><br/>Built-up: ${bPct}% · Agri: ${fmt(st.agri)} km²`, { sticky: true });
          }
        }).addTo(swipeLeftLayer);

        L.geoJSON(talukasGeoJSON, {
          pane: "swipeRightPane",
          style: (f) => {
            const name = f.properties.name;
            const col = swipeColorFor(name, swipeRightYear);
            const selected = activeTaluka === "ALL" || activeTaluka === name;
            return { color: "#0f172a", weight: selected ? 1.8 : 0.8, fillColor: col, fillOpacity: selected ? 0.58 : 0.14 };
          },
          onEachFeature: (f, layer) => {
            const n = f.properties.name;
            const st = D.talukaYearly[n][swipeRightYear];
            const bPct = ((st.built / D.talukaMeta[n].area) * 100).toFixed(1);
            layer.bindTooltip(`<strong>${n} (${swipeRightYear})</strong><br/>Built-up: ${bPct}% · Agri: ${fmt(st.agri)} km²`, { sticky: true });
          }
        }).addTo(swipeRightLayer);
      } else {
        const gj = L.geoJSON(talukasGeoJSON, {
          style: (f) => {
            const name = f.properties.name;
            const isSel = activeTaluka === name;
            const dimmed = activeTaluka !== "ALL" && !isSel;
            const dom = dominantCat(D.talukaYearly[name][activeYear]);
            return {
              color: isSel ? "#0f172a" : "#ffffff",
              weight: isSel ? 2.8 : 1.3,
              fillColor: showFill ? dom.color : "#38bdf8",
              fillOpacity: !showFill ? (isSel ? 0.08 : 0) : (dimmed ? 0.12 : (isSel ? 0.48 : 0.36))
            };
          },
          onEachFeature: (f, layer) => {
            const name = f.properties.name;
            layerByTaluka[name] = layer;
            const tm = D.talukaMeta[name];
            const st = D.talukaYearly[name][activeYear];
            layer.bindTooltip(
              `<strong>${name}</strong> (${fmt(tm.area)} km²)<br/>Agri: ${fmt(st.agri)} · Water: ${fmt(st.water)} · Built: ${fmt(st.built)}`,
              { sticky: true }
            );
            layer.on("click", () => {
              activeTaluka = activeTaluka === name ? "ALL" : name;
              talukaSelect.value = activeTaluka;
              refreshAll();
              if (activeTaluka !== "ALL") mainMap.fitBounds(layer.getBounds(), { padding: [24, 24] });
              else fitDistrict();
            });
          }
        }).addTo(talukaLayer);
        void gj;
      }
    }

    // Alert markers
    const visibleAlerts = activeTaluka === "ALL" ? D.alerts : D.alerts.filter((a) => a.taluka === activeTaluka);
    visibleAlerts.forEach((a) => {
      const col = a.severity === "high" ? "#b91c1c" : a.severity === "medium" ? "#b45309" : "#0369a1";
      L.circleMarker(a.coords, { radius: 7, color: "#fff", weight: 2, fillColor: col, fillOpacity: 0.95 })
        .bindPopup(`<strong>${a.title}</strong><br/>${a.taluka} · ${a.change}<br/><small>${a.desc}</small>`)
        .addTo(alertLayer);
    });
    if (showAlerts) alertLayer.addTo(mainMap);
    else mainMap.removeLayer(alertLayer);

    // Optional real GEE Sentinel-2 raster PNG overlay (./data/raster/lulc-YEAR.png)
    if (rasterOverlay) { mainMap.removeLayer(rasterOverlay); rasterOverlay = null; }
    if (showRaster && talukasGeoJSON) {
      const b = L.geoJSON(talukasGeoJSON).getBounds();
      const url = `./data/raster/lulc-${activeYear}.png`;
      rasterOverlay = L.imageOverlay(url, b, { opacity: 0.78, interactive: false });
      rasterOverlay.on("error", () => {
        showRaster = false;
        document.getElementById("btn-toggle-raster")?.classList.remove("active");
        if (rasterOverlay) { mainMap.removeLayer(rasterOverlay); rasterOverlay = null; }
        mainMapCtrl?.showHint(`No raster PNG yet for ${activeYear} — save to web/data/raster/lulc-${activeYear}.png`);
      });
      rasterOverlay.addTo(mainMap);
    }

    applySwipeClip();
  }

  function fitDistrict() {
    if (talukasGeoJSON) {
      const b = L.geoJSON(talukasGeoJSON).getBounds();
      mainMap.fitBounds(b, { padding: [18, 18] });
    } else {
      mainMap.setView(D.meta.center, D.meta.zoom);
    }
  }

  // --- KPIs, Legend & Quick Taluka List ---
  function renderKPIsAndLegend() {
    const { stats, area, label } = getStats(activeYear, activeTaluka);
    const { stats: base } = getStats(D.years[0], activeTaluka);
    const p = (v) => ((v / area) * 100).toFixed(1);
    const alertsHere = activeTaluka === "ALL" ? D.alerts : D.alerts.filter((a) => a.taluka === activeTaluka);
    const highCount = alertsHere.filter((a) => a.severity === "high").length;

    document.getElementById("kpi-row").innerHTML = `
      <div class="kpi"><div class="kpi-k">Scope Area</div><div class="kpi-v">${fmt(area)} km²</div><div class="kpi-d">${label} · ${activeYear}</div></div>
      <div class="kpi"><div class="kpi-k"><span class="swatch" style="background:#22c55e"></span>Agricultural Land</div><div class="kpi-v">${fmt(stats.agri)} km²</div><div class="kpi-d">${p(stats.agri)}% · <span class="${stats.agri - base.agri >= 0 ? "up" : "down"}">${signed(stats.agri - base.agri)} km²</span></div></div>
      <div class="kpi"><div class="kpi-k"><span class="swatch" style="background:#3b82f6"></span>Water Bodies</div><div class="kpi-v">${fmt(stats.water)} km²</div><div class="kpi-d">${p(stats.water)}% · <span class="${stats.water - base.water >= 0 ? "up" : "down"}">${signed(stats.water - base.water)} km²</span></div></div>
      <div class="kpi"><div class="kpi-k"><span class="swatch" style="background:#ef4444"></span>Built-up Area</div><div class="kpi-v">${fmt(stats.built)} km²</div><div class="kpi-d">${p(stats.built)}% · <span class="down">${signed(stats.built - base.built)} km²</span></div></div>
      <div class="kpi"><div class="kpi-k">Active Alerts</div><div class="kpi-v">${alertsHere.length}</div><div class="kpi-d">${highCount} high severity</div></div>
    `;

    document.getElementById("legend-scope").textContent = `${activeTaluka === "ALL" ? "District" : activeTaluka} · ${activeYear}`;
    document.getElementById("lulc-legend").innerHTML = D.categories
      .map((c) => `<div class="list-row"><span class="l"><span class="swatch" style="background:${c.color}"></span>${c.name}</span><span class="r">${fmt(stats[c.id])} km² (${p(stats[c.id])}%)</span></div>`)
      .join("");

    document.getElementById("taluka-quick-list").innerHTML = Object.entries(D.talukaMeta)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, m]) => `
        <div class="list-row clickable" data-pick-taluka="${name}" style="${activeTaluka === name ? "border-color:#0369a1;background:#e0f2fe;" : ""}">
          <span>${name}</span>
          <span class="r">${fmt(m.area)}</span>
        </div>
      `)
      .join("");

    document.querySelectorAll("[data-pick-taluka]").forEach((row) => {
      row.addEventListener("click", () => {
        activeTaluka = row.dataset.pickTaluka;
        talukaSelect.value = activeTaluka;
        refreshAll();
        if (layerByTaluka[activeTaluka]) mainMap.fitBounds(layerByTaluka[activeTaluka].getBounds(), { padding: [24, 24] });
      });
    });

    document.getElementById("print-meta").textContent =
      `Scope: ${label}  |  Year: ${activeYear}  |  Total Area: ${fmt(area)} km²  |  Generated: ${new Date().toLocaleString()}  |  Mode: ${D.meta.statsMode}`;
  }

  // --- Charts & 11-Taluka Matrix ---
  let pieChart, barChart, compareChart, trendChart;

  function renderCharts() {
    const { stats, area, label } = getStats(activeYear, activeTaluka);
    document.getElementById("pie-scope").textContent = `${label} · ${activeYear}`;
    document.getElementById("bar-scope").textContent = `${label} · ${activeYear}`;
    document.getElementById("matrix-year").textContent = activeYear;

    const labels = D.categories.map((c) => c.name);
    const values = D.categories.map((c) => stats[c.id]);
    const colors = D.categories.map((c) => c.color);

    if (pieChart) pieChart.destroy();
    pieChart = new Chart(document.getElementById("chart-pie"), {
      type: "doughnut",
      data: { labels, datasets: [{ data: values, backgroundColor: colors, borderColor: "#ffffff", borderWidth: 2 }] },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { position: "bottom", labels: { color: "#334155", boxWidth: 11, font: { size: 11 } } },
          tooltip: { callbacks: { label: (ctx) => `${ctx.label}: ${fmt(ctx.raw)} km² (${((ctx.raw / area) * 100).toFixed(1)}%)` } }
        }
      }
    });

    if (barChart) barChart.destroy();
    barChart = new Chart(document.getElementById("chart-bar"), {
      type: "bar",
      data: { labels, datasets: [{ label: "km²", data: values, backgroundColor: colors, borderRadius: 2 }] },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: {
          x: { ticks: { color: "#334155", font: { size: 11 } }, grid: { display: false } },
          y: { ticks: { color: "#64748b", font: { size: 11 } }, grid: { color: "#e2e8f0" } }
        }
      }
    });

    document.querySelector("#taluka-matrix-table tbody").innerHTML = Object.entries(D.talukaMeta)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, m]) => {
        const s = D.talukaYearly[name][activeYear];
        const hi = activeTaluka === name ? 'style="background:#e0f2fe;font-weight:600;"' : "";
        return `<tr ${hi}><td>${name}</td><td class="num">${fmt(m.area)}</td><td class="num">${fmt(s.agri)}</td><td class="num">${fmt(s.water)}</td><td class="num">${fmt(s.built)}</td><td class="num">${fmt(s.open)}</td><td class="num">${fmt(s.veg)}</td><td class="num">${m.ndvi2025.toFixed(2)}</td></tr>`;
      })
      .join("");
  }

  // --- Compare / Trend ---
  function renderCompare() {
    const y1 = Number(cmpFrom.value);
    const y2 = Number(cmpTo.value);
    const { stats: s1, label } = getStats(y1, activeTaluka);
    const { stats: s2 } = getStats(y2, activeTaluka);
    document.getElementById("cmp-span").textContent = `${label} · ${y1} → ${y2}`;
    document.getElementById("cmp-h1").textContent = y1;
    document.getElementById("cmp-h2").textContent = y2;

    if (compareChart) compareChart.destroy();
    compareChart = new Chart(document.getElementById("chart-compare"), {
      type: "bar",
      data: {
        labels: D.categories.map((c) => c.name),
        datasets: [
          { label: `${y1}`, data: D.categories.map((c) => s1[c.id]), backgroundColor: "#94a3b8", borderRadius: 2 },
          { label: `${y2}`, data: D.categories.map((c) => s2[c.id]), backgroundColor: D.categories.map((c) => c.color), borderRadius: 2 }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { labels: { color: "#334155" } } },
        scales: { x: { grid: { display: false } }, y: { grid: { color: "#e2e8f0" } } }
      }
    });

    if (trendChart) trendChart.destroy();
    trendChart = new Chart(document.getElementById("chart-trend"), {
      type: "line",
      data: {
        labels: D.years,
        datasets: D.categories.map((c) => ({
          label: c.name,
          data: D.years.map((y) => getStats(y, activeTaluka).stats[c.id]),
          borderColor: c.color,
          backgroundColor: c.color,
          borderWidth: 2,
          tension: 0.2,
          fill: false
        }))
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { position: "bottom", labels: { boxWidth: 10, font: { size: 11 } } } },
        scales: { x: { grid: { color: "#e2e8f0" } }, y: { grid: { color: "#e2e8f0" } } }
      }
    });

    document.querySelector("#compare-table tbody").innerHTML = D.categories
      .map((c) => {
        const diff = s2[c.id] - s1[c.id];
        const diffPct = ((diff / s1[c.id]) * 100).toFixed(1);
        return `<tr><td><span class="swatch" style="background:${c.color};margin-right:6px"></span>${c.name}</td><td class="num">${fmt(s1[c.id])}</td><td class="num">${fmt(s2[c.id])}</td><td class="num ${diff >= 0 ? "up" : "down"}">${signed(diff)}</td><td class="num ${diff >= 0 ? "up" : "down"}">${diff >= 0 ? "+" : ""}${diffPct}%</td></tr>`;
      })
      .join("");
  }

  // --- Alerts ---
  function renderAlerts() {
    const f = document.getElementById("alert-filter").value;
    const baseList = activeTaluka === "ALL" ? D.alerts : D.alerts.filter((a) => a.taluka === activeTaluka);
    const list = f === "all" ? baseList : baseList.filter((a) => a.severity === f);
    document.getElementById("alert-count").textContent = D.alerts.length;
    document.getElementById("alert-list").innerHTML = list.length
      ? list.map((a) => `
          <div class="alert-row ${a.severity}">
            <div>
              <div style="font-weight:600;margin-bottom:2px;"><span class="sev ${a.severity}">${a.severity}</span> &nbsp;${a.title}</div>
              <div style="font-size:12px;color:#475569;">${a.desc}</div>
              <div class="mono" style="font-size:11px;margin-top:3px;"><strong>${a.change}</strong> · Taluka: ${a.taluka}</div>
            </div>
            <button class="btn sm" data-zoom-alert="${a.id}">Locate</button>
          </div>
        `).join("")
      : `<div class="callout">No alerts match the selected filter.</div>`;

    document.querySelectorAll("[data-zoom-alert]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const a = D.alerts.find((x) => x.id === btn.dataset.zoomAlert);
        if (!a) return;
        showAlerts = true;
        document.getElementById("btn-toggle-alerts").classList.add("active");
        switchView("map");
        renderMainMap();
        setTimeout(() => mainMap.setView(a.coords, a.zoom), 120);
      });
    });
  }

  // --- Choropleth Maps: RWH, NDVI, Flood ---
  let rwhMap, ndviMap, floodMap, floodLayer;

  function initRwhMap() {
    if (!talukasGeoJSON) return;
    if (!rwhMap) {
      rwhMap = L.map("rwh-map", { center: D.meta.center, zoom: D.meta.zoom, scrollWheelZoom: false, layers: [createBaseLayers().light] });
      L.control.scale({ metric: true, imperial: false }).addTo(rwhMap);
      attachSmartMapScroll(rwhMap, "rwh-map-shell");
    }
    rwhMap.eachLayer((l) => { if (l instanceof L.GeoJSON) rwhMap.removeLayer(l); });
    const g = L.geoJSON(talukasGeoJSON, {
      style: (f) => {
        const m = D.talukaMeta[f.properties.name];
        const col = m.rwhScore >= 80 ? "#0284c7" : m.rwhScore >= 60 ? "#d97706" : "#64748b";
        return { color: "#fff", weight: activeTaluka === f.properties.name ? 3 : 1.2, fillColor: col, fillOpacity: activeTaluka === "ALL" || activeTaluka === f.properties.name ? 0.62 : 0.16 };
      },
      onEachFeature: (f, l) => {
        const m = D.talukaMeta[f.properties.name];
        l.bindPopup(`<strong>${f.properties.name}</strong><br/>Suitability: ${m.rwhScore}/100 (${m.rwhLevel})<br/>Soil: ${m.soil}<br/>Rainfall: ${m.rainfallMm} mm/yr · Slope: ${m.slopeDeg}°`);
      }
    }).addTo(rwhMap);
    rwhMap.fitBounds(g.getBounds(), { padding: [14, 14] });
    document.getElementById("rwh-list").innerHTML = Object.entries(D.talukaMeta)
      .sort((a, b) => b[1].rwhScore - a[1].rwhScore)
      .map(([n, m]) => `<div class="list-row"><span>${n}</span><span class="r">${m.rwhScore}/100 (${m.rwhLevel})</span></div>`).join("");
    setTimeout(() => rwhMap.invalidateSize(), 80);
  }

  function initNdviMap() {
    if (!talukasGeoJSON) return;
    if (!ndviMap) {
      ndviMap = L.map("ndvi-map", { center: D.meta.center, zoom: D.meta.zoom, scrollWheelZoom: false, layers: [createBaseLayers().light] });
      L.control.scale({ metric: true, imperial: false }).addTo(ndviMap);
      attachSmartMapScroll(ndviMap, "ndvi-map-shell");
    }
    ndviMap.eachLayer((l) => { if (l instanceof L.GeoJSON) ndviMap.removeLayer(l); });
    const g = L.geoJSON(talukasGeoJSON, {
      style: (f) => {
        const m = D.talukaMeta[f.properties.name];
        const col = m.ndvi2025 < 0.25 ? "#dc2626" : m.ndvi2025 <= 0.45 ? "#d97706" : "#16a34a";
        return { color: "#fff", weight: activeTaluka === f.properties.name ? 3 : 1.2, fillColor: col, fillOpacity: activeTaluka === "ALL" || activeTaluka === f.properties.name ? 0.65 : 0.16 };
      },
      onEachFeature: (f, l) => {
        const m = D.talukaMeta[f.properties.name];
        const status = m.ndvi2025 < 0.25 ? "Severe Stress" : m.ndvi2025 <= 0.45 ? "Moderate Stress" : "Healthy";
        l.bindPopup(`<strong>${f.properties.name}</strong><br/>Status: ${status}<br/>Mean NDVI: ${m.ndvi2025.toFixed(2)} (${m.ndviDelta >= 0 ? "+" : ""}${m.ndviDelta.toFixed(2)})`);
      }
    }).addTo(ndviMap);
    ndviMap.fitBounds(g.getBounds(), { padding: [14, 14] });
    document.getElementById("ndvi-list").innerHTML = Object.entries(D.talukaMeta)
      .sort((a, b) => a[1].ndvi2025 - b[1].ndvi2025)
      .map(([n, m]) => `<div class="list-row"><span>${n}</span><span class="r">${m.ndvi2025.toFixed(2)}</span></div>`).join("");
    setTimeout(() => ndviMap.invalidateSize(), 80);
  }

  function renderFlood() {
    if (!floodMap || !talukasGeoJSON) return;
    floodLayer.clearLayers();
    L.geoJSON(talukasGeoJSON, {
      style: (f) => {
        const km = D.talukaMeta[f.properties.name].floodKm2;
        return {
          color: "#fff",
          weight: 1.1,
          fillColor: floodMode === "before" ? "#60a5fa" : (km >= 60 ? "#1d4ed8" : km >= 30 ? "#3b82f6" : "#93c5fd"),
          fillOpacity: floodMode === "before" ? 0.12 : 0.48
        };
      }
    }).addTo(floodLayer);
    if (floodMode === "after") {
      D.floodEvent.zones.forEach((z) => {
        L.polygon(z.coords, { color: "#1e3a8a", weight: 2, fillColor: "#0284c7", fillOpacity: 0.72 })
          .bindPopup(`<strong>${z.name}</strong><br/>Taluka: ${z.taluka}<br/>Affected: ${fmt(z.areaKm2)} km²<br/>Depth: ${z.depth}`)
          .addTo(floodLayer);
      });
    }
    document.getElementById("flood-label").textContent = floodMode === "before" ? "Pre-Flood" : "Post-Flood";
    document.getElementById("flood-stats").innerHTML = floodMode === "before"
      ? `<div class="list-row"><span>Baseline Date</span><span class="r">${D.floodEvent.beforeDate}</span></div>
         <div class="list-row"><span>Normal Water Extent</span><span class="r">${fmt(D.districtYearly[2025].water)} km²</span></div>`
      : `<div class="list-row"><span>Event Date</span><span class="r">${D.floodEvent.afterDate}</span></div>
         <div class="list-row"><span>Total Affected Area</span><span class="r"><strong>${fmt(D.floodEvent.affectedAreaKm2)} km²</strong></span></div>`
        + D.floodEvent.zones.map((z) => `<div class="list-row"><span>${z.taluka}</span><span class="r">${fmt(z.areaKm2)} km²</span></div>`).join("");
  }

  function initFloodMap() {
    if (!floodMap) {
      floodMap = L.map("flood-map", { center: D.meta.center, zoom: D.meta.zoom, scrollWheelZoom: false, layers: [createBaseLayers().sat] });
      L.control.scale({ metric: true, imperial: false }).addTo(floodMap);
      floodLayer = L.layerGroup().addTo(floodMap);
      attachSmartMapScroll(floodMap, "flood-map-shell");
    }
    renderFlood();
    setTimeout(() => floodMap.invalidateSize(), 80);
  }

  // --- Model Accuracy ---
  function renderAccuracy() {
    const a = D.accuracy;
    document.getElementById("acc-kpis").innerHTML = `
      <div class="kpi"><div class="kpi-k">Overall Accuracy</div><div class="kpi-v up">${a.overallAccuracy}%</div><div class="kpi-d">Validation holdout</div></div>
      <div class="kpi"><div class="kpi-k">Cohen's Kappa (κ)</div><div class="kpi-v">${a.kappa}</div><div class="kpi-d">Strong agreement</div></div>
      <div class="kpi"><div class="kpi-k">Training Samples</div><div class="kpi-v">${fmtInt(a.trainingSamples)}</div><div class="kpi-d">Stratified points</div></div>
      <div class="kpi"><div class="kpi-k">Validation Samples</div><div class="kpi-v">${fmtInt(a.validationSamples)}</div><div class="kpi-d">25% holdout</div></div>
    `;
    const head = `<thead><tr><th>Actual \\ Pred</th>${a.labels.map((l) => `<th class="num">${l}</th>`).join("")}</tr></thead>`;
    const body = a.matrix.map((row, i) => `<tr><td><strong>${a.labels[i]}</strong></td>${row.map((v, j) => `<td class="num ${i === j ? "cm-diag" : ""}">${v}</td>`).join("")}</tr>`).join("");
    document.getElementById("cm-table").innerHTML = head + `<tbody>${body}</tbody>`;
    document.querySelector("#class-metrics-table tbody").innerHTML = a.perClass
      .map((p) => `<tr><td>${p.name}</td><td class="num">${p.precision.toFixed(1)}%</td><td class="num">${p.recall.toFixed(1)}%</td><td class="num"><strong>${p.f1.toFixed(1)}%</strong></td></tr>`).join("");
    document.getElementById("model-desc").textContent = `${a.model}. Authenticate Google Earth Engine and run pipeline/gee_export_solapur.py to overwrite these validation metrics with live Sentinel-2 training results.`;
  }

  // --- Upload & Classify Satellite Image (FastAPI /api/classify) ---
  const dropzone = document.getElementById("dropzone");
  const uploadInput = document.getElementById("upload-input");
  const btnRunClassify = document.getElementById("btn-run-classify");
  const uploadStatus = document.getElementById("upload-status");

  function setUploadFile(file) {
    if (!file) return;
    selectedUploadFile = file;
    btnRunClassify.disabled = false;
    uploadStatus.textContent = `Selected: ${file.name} (${(file.size / 1024).toFixed(1)} KB). Click Run Classification.`;
    const reader = new FileReader();
    reader.onload = () => {
      document.getElementById("img-orig").src = reader.result;
      document.getElementById("img-orig-bg").src = reader.result;
    };
    if (/\.(png|jpg|jpeg|webp)$/i.test(file.name)) reader.readAsDataURL(file);
  }

  dropzone.addEventListener("click", () => uploadInput.click());
  uploadInput.addEventListener("change", () => setUploadFile(uploadInput.files[0]));
  dropzone.addEventListener("dragover", (e) => { e.preventDefault(); dropzone.classList.add("drag"); });
  dropzone.addEventListener("dragleave", () => dropzone.classList.remove("drag"));
  dropzone.addEventListener("drop", (e) => { e.preventDefault(); dropzone.classList.remove("drag"); setUploadFile(e.dataTransfer.files[0]); });

  btnRunClassify.addEventListener("click", async () => {
    if (!selectedUploadFile) return;
    btnRunClassify.disabled = true;
    uploadStatus.textContent = "Running spectral + texture 5-class classification on Python FastAPI backend...";
    const fd = new FormData();
    fd.append("file", selectedUploadFile);
    const areaVal = document.getElementById("upload-area-km2").value.trim();
    if (areaVal) fd.append("area_km2", areaVal);

    try {
      const res = await fetch("/api/classify", { method: "POST", body: fd });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);
      lastClassifyResult = data;

      document.getElementById("img-orig").src = data.original_png;
      document.getElementById("img-orig-bg").src = data.original_png;
      document.getElementById("img-cls").src = data.classified_png;
      document.getElementById("btn-dl-classified").disabled = false;
      document.getElementById("btn-dl-class-csv").disabled = false;

      document.getElementById("upload-metrics").innerHTML = `
        <div class="list-row"><span>Engine Mode</span><span class="r">${data.mode}</span></div>
        <div class="list-row"><span>Image Size</span><span class="r">${data.width} × ${data.height} px (${fmtInt(data.total_pixels)} valid)</span></div>
        <div class="list-row"><span>Dominant Class</span><span class="r"><strong>${data.dominant_class}</strong></span></div>
        <div class="list-row"><span>NDVI / Health Proxy</span><span class="r">${data.vegetation_health_index.toFixed(3)}</span></div>
        <div class="list-row"><span>Latency</span><span class="r">${data.processing_ms} ms</span></div>
      `;
      document.querySelector("#upload-table tbody").innerHTML = data.classes
        .map((c) => `<tr><td><span class="swatch" style="background:${c.color};margin-right:6px"></span>${c.name}</td><td class="num">${fmtInt(c.pixels)}</td><td class="num">${c.percent.toFixed(2)}%</td><td class="num">${c.area_km2 !== null ? fmt(c.area_km2, 2) : "—"}</td></tr>`).join("");
      uploadStatus.textContent = `Classified ${data.filename} in ${data.processing_ms} ms.`;
    } catch (err) {
      uploadStatus.textContent = `Classification error: ${err.message}. Ensure FastAPI backend is running (Start-Solapur-LULC.cmd).`;
    } finally {
      btnRunClassify.disabled = false;
    }
  });

  document.getElementById("overlay-opacity").addEventListener("input", (e) => {
    const v = e.target.value;
    document.getElementById("opacity-val").textContent = `${v}%`;
    document.getElementById("img-cls").style.opacity = String(v / 100);
  });

  document.getElementById("btn-dl-classified").addEventListener("click", () => {
    if (!lastClassifyResult) return;
    const a = document.createElement("a");
    a.href = lastClassifyResult.classified_png;
    a.download = `classified-${lastClassifyResult.filename.replace(/\.[^.]+$/, "")}.png`;
    a.click();
  });

  document.getElementById("btn-dl-class-csv").addEventListener("click", () => {
    if (!lastClassifyResult) return;
    const rows = [["Class", "Pixels", "Share (%)", "Area (km2)"]];
    lastClassifyResult.classes.forEach((c) => rows.push([c.name, c.pixels, c.percent, c.area_km2 ?? ""]));
    downloadCSV(rows, "classified-image-summary.csv");
  });

  // --- Backend & GEE Diagnostics ---
  async function checkBackendAndGee() {
    const apiPill = document.getElementById("api-pill");
    const geePill = document.getElementById("gee-pill");
    try {
      const r = await fetch("/api/health", { signal: AbortSignal.timeout(3000) });
      const h = await r.json();
      apiOnline = r.ok;
      apiPill.textContent = "LIVE";
      apiPill.className = "status-pill ok";
      geePill.textContent = h.gee_authenticated ? "READY" : "UNAUTH";
      geePill.className = `status-pill ${h.gee_authenticated ? "ok" : "warn"}`;
      if (h.live_gee_export) {
        const b = document.getElementById("data-badge");
        b.textContent = "LIVE GEE";
        b.className = "tag-live";
      }
    } catch {
      apiOnline = false;
      apiPill.textContent = "OFFLINE";
      apiPill.className = "status-pill warn";
    }
    try {
      const gr = await fetch("/api/gee/status", { signal: AbortSignal.timeout(3000) });
      if (!gr.ok) return;
      const g = await gr.json();
      document.getElementById("btn-run-gee").disabled = !(g.package_installed && g.authenticated);
      document.getElementById("gee-status-list").innerHTML = `
        <div class="list-row"><span>earthengine-api installed</span><span class="r">${g.package_installed ? "YES" : "NO"}</span></div>
        <div class="list-row"><span>Credentials (~/.config/earthengine)</span><span class="r">${g.authenticated ? "AUTHENTICATED" : "NOT FOUND"}</span></div>
        <div class="list-row"><span>Live Export File</span><span class="r">${g.export_present ? `PRESENT (${g.export_meta?.updated || ""})` : "NONE (using demo stats)"}</span></div>
        <div class="list-row"><span>Export Job</span><span class="r">${g.job?.running ? "RUNNING..." : (g.job?.returncode === 0 ? "COMPLETED" : "IDLE")}</span></div>
      `;
      if (g.job?.log) {
        const el = document.getElementById("gee-log");
        el.style.display = "block";
        el.textContent = g.job.log;
      }
    } catch {}
  }

  document.getElementById("btn-refresh-gee").addEventListener("click", checkBackendAndGee);
  document.getElementById("btn-run-gee").addEventListener("click", async () => {
    const project = document.getElementById("gee-project-id").value.trim() || null;
    const res = await fetch("/api/gee/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ project, years: D.years })
    });
    const out = await res.json();
    const el = document.getElementById("gee-log");
    el.style.display = "block";
    el.textContent = out.message || JSON.stringify(out, null, 2);
    checkBackendAndGee();
  });

  // --- Shared CSV Downloader ---
  function downloadCSV(rows, filename) {
    const csv = rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(",")).join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  // --- Mobile Navigation Drawer & Resize Coordination ---
  const railEl = document.getElementById("rail");
  const railBackdrop = document.getElementById("rail-backdrop");
  const btnMobileMenu = document.getElementById("btn-mobile-menu");
  const btnCloseRail = document.getElementById("btn-close-rail");

  function setDrawerOpen(open) {
    if (!railEl || !railBackdrop) return;
    railEl.classList.toggle("open", open);
    railBackdrop.classList.toggle("open", open);
    btnMobileMenu?.setAttribute("aria-expanded", String(open));
    document.body.style.overflow = open ? "hidden" : "";
  }
  btnMobileMenu?.addEventListener("click", () => setDrawerOpen(!railEl.classList.contains("open")));
  btnCloseRail?.addEventListener("click", () => setDrawerOpen(false));
  railBackdrop?.addEventListener("click", () => setDrawerOpen(false));
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && railEl?.classList.contains("open")) setDrawerOpen(false);
  });

  let resizeTimer = null;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (window.innerWidth > 1080) setDrawerOpen(false);
      smartMapControllers.forEach((c) => c.syncUi());
      mainMap.invalidateSize();
      applySwipeClip();
      if (rwhMap) rwhMap.invalidateSize();
      if (ndviMap) ndviMap.invalidateSize();
      if (floodMap) floodMap.invalidateSize();
    }, 120);
  });

  // --- View Switching & Event Wiring ---
  function switchView(id) {
    setDrawerOpen(false);
    document.querySelectorAll(".nav button").forEach((b) => b.classList.toggle("active", b.dataset.view === id));
    document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${id}`));
    const [t, s] = VIEW_META[id];
    document.getElementById("view-title").textContent = t;
    document.getElementById("view-sub").textContent = s;

    if (id === "map") setTimeout(() => { mainMap.invalidateSize(); applySwipeClip(); }, 70);
    if (id === "charts") renderCharts();
    if (id === "compare") renderCompare();
    if (id === "alerts") renderAlerts();
    if (id === "rwh") initRwhMap();
    if (id === "ndvi") initNdviMap();
    if (id === "flood") initFloodMap();
    if (id === "gee") checkBackendAndGee();
  }

  document.querySelectorAll(".nav button").forEach((b) => b.addEventListener("click", () => switchView(b.dataset.view)));

  function refreshAll() {
    renderKPIsAndLegend();
    renderMainMap();
    renderCharts();
    renderCompare();
    renderAlerts();
    if (rwhMap) initRwhMap();
    if (ndviMap) initNdviMap();
    if (floodMap) renderFlood();
  }

  talukaSelect.addEventListener("change", () => {
    activeTaluka = talukaSelect.value;
    refreshAll();
    if (activeTaluka !== "ALL" && layerByTaluka[activeTaluka]) mainMap.fitBounds(layerByTaluka[activeTaluka].getBounds(), { padding: [24, 24] });
    else fitDistrict();
  });
  yearSelect.addEventListener("change", () => { activeYear = Number(yearSelect.value); refreshAll(); });
  cmpFrom.addEventListener("change", renderCompare);
  cmpTo.addEventListener("change", renderCompare);
  swipeLeftSel.addEventListener("change", () => { swipeLeftYear = Number(swipeLeftSel.value); renderMainMap(); });
  swipeRightSel.addEventListener("change", () => { swipeRightYear = Number(swipeRightSel.value); renderMainMap(); });
  document.getElementById("alert-filter").addEventListener("change", renderAlerts);

  document.querySelectorAll("[data-basemap]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-basemap]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      Object.entries(mainBases).forEach(([k, l]) => { if (k === btn.dataset.basemap) l.addTo(mainMap); else mainMap.removeLayer(l); });
    });
  });
  document.getElementById("btn-toggle-fill").addEventListener("click", (e) => { showFill = !showFill; e.currentTarget.classList.toggle("active", showFill); renderMainMap(); });
  document.getElementById("btn-toggle-raster").addEventListener("click", (e) => { showRaster = !showRaster; e.currentTarget.classList.toggle("active", showRaster); renderMainMap(); });
  document.getElementById("btn-toggle-alerts").addEventListener("click", (e) => { showAlerts = !showAlerts; e.currentTarget.classList.toggle("active", showAlerts); renderMainMap(); });
  document.getElementById("btn-toggle-swipe").addEventListener("click", (e) => { swipeActive = !swipeActive; e.currentTarget.classList.toggle("active", swipeActive); renderMainMap(); });
  document.getElementById("btn-reset-map").addEventListener("click", fitDistrict);
  document.getElementById("btn-flood-before").addEventListener("click", (e) => { floodMode = "before"; e.currentTarget.classList.add("active"); document.getElementById("btn-flood-after").classList.remove("active"); renderFlood(); });
  document.getElementById("btn-flood-after").addEventListener("click", (e) => { floodMode = "after"; e.currentTarget.classList.add("active"); document.getElementById("btn-flood-before").classList.remove("active"); renderFlood(); });

  document.getElementById("btn-export-csv").addEventListener("click", () => {
    const header = ["Taluka", "Total (km2)", ...D.categories.map((c) => `${c.name} (${activeYear} km2)`), "NDVI 2025", "RWH Score", "Flood Affected (km2)"];
    const names = activeTaluka === "ALL" ? Object.keys(D.talukaMeta).sort() : [activeTaluka];
    const rows = names.map((n) => {
      const m = D.talukaMeta[n];
      const s = D.talukaYearly[n][activeYear];
      return [n, m.area, ...D.categories.map((c) => s[c.id]), m.ndvi2025, m.rwhScore, m.floodKm2];
    });
    downloadCSV([header, ...rows], `solapur-lulc-${activeTaluka.toLowerCase().replace(/\s+/g, "-")}-${activeYear}.csv`);
  });

  // One-click PDF Report (triggers crisp @media print A4 engineering layout)
  document.getElementById("btn-pdf-report").addEventListener("click", () => {
    renderKPIsAndLegend();
    renderCharts();
    renderCompare();
    renderAlerts();
    renderAccuracy();
    setTimeout(() => window.print(), 250);
  });

  // --- Bootstrap: Load Official 11-Taluka GeoJSON ---
  (async function init() {
    renderKPIsAndLegend();
    renderAlerts();
    renderAccuracy();
    checkBackendAndGee();

    try {
      const res = await fetch("./data/solapur-talukas.geojson");
      if (res.ok) {
        talukasGeoJSON = await res.json();
        renderMainMap();
        fitDistrict();
      }
    } catch (err) {
      console.error("Failed to load solapur-talukas.geojson:", err);
    }
    void apiOnline;
    void lastAoiResult;
  })();
})();
