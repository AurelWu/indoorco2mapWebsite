import { MAX_VALID_PPM } from './dataLoader.js';

export class MapManager {
  constructor(containerId = 'map', styleUrl = './styles/osm-style.json') {
    this.useIaqs = false;
    this.containerId = containerId;
    this.styleUrl = styleUrl;
    this.map = null;
    this.deckOverlay = null;
    this.isHovering = false;
    this.tooltipEl = null;
    this.markerSize = 1;
    this.markerStyle = 'style1';
    this.colorScheme = 'BlueYellowRed';
    this.textLayer = null;
    this.iconLayer = null;
    this.highlightLayer = null;
    this.currentMarkerData = [];
    this.enableLabels = true;
    this.labelSize = 12;
    this.selectedMarker = null;
    this.params = this.getURLParams();

    this.center = this.params ? [this.params.lng, this.params.lat] : [10.4515, 51.1657];
    this.zoom = this.params?.zoom ?? 6;
    
  }

  setUseIaqs(enabled) {
  this.useIaqs = !!enabled;
}

  getURLParams() {
        const params = new URLSearchParams(window.location.search);
        const lat = parseFloat(params.get('lat'));
        const lng = parseFloat(params.get('lng'));
        const zoom = parseFloat(params.get('zoom'), 10);
        
        if (!isNaN(lat) && !isNaN(lng)) {
            return { lat, lng, zoom: !isNaN(zoom) ? zoom : undefined };
        }
        return null;
    }

    updateURLFromMap() {
        const center = this.map.getCenter();
        const zoom = this.map.getZoom().toFixed(2);
        const newUrl = `${window.location.pathname}?lat=${center.lat.toFixed(5)}&lng=${center.lng.toFixed(5)}&zoom=${zoom}`;
        window.history.replaceState({}, '', newUrl);
    }

  async loadImageAsync(src) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = reject;
      image.src = src;
    });
  }

  setMarkerSize(size) {
  if (size !== undefined) {
    this.markerSize = size;
  }
}

setMarkerStyle(style) {
  if (style !== undefined) {
    this.markerStyle = style;
  }
}

setShowLabels(enabled) {
  if (enabled !== undefined) {
    this.enableLabels = enabled;
  }
}

setColorScheme(scheme) {
  if (scheme !== undefined) {
    this.colorScheme = scheme;
  }
}

setFontSize(fontSize) {
  const parsed = parseInt(fontSize, 10);
  this.labelSize = isNaN(parsed) ? 12 : parsed;
  this.renderTextLabels(this.currentMarkerData);
}

showPopup(data) {
  const existingPopup = document.getElementById('marker-popup');
  if (existingPopup) existingPopup.remove();

  const popup = document.createElement('div');
  popup.id = 'marker-popup';
  popup.className = 'marker-popup';
  document.body.appendChild(popup);

  const pageSize = 5;
  let currentPage = 0;

  const sortedMeasurements = [...data.measurementData].sort((a, b) => b.startTime - a.startTime);
  const title = `<div class="popup-title">${data.nwrname}<span class="popup-title-stat"> — Ø ${Math.round(data.ppmavg)} ppm CO₂</span></div>`;

  function renderPage() {
    const start = currentPage * pageSize;
    const end = start + pageSize;
    const pageData = sortedMeasurements.slice(start, end);

    const canvasId = 'co2ChartCanvas';
    const canvasHtml = `<div class="popup-chart-wrap"><canvas id="${canvasId}"></canvas></div>`;

    const hasPrev = currentPage > 0;
    const hasNext = end < sortedMeasurements.length;

    const paginationHtml = `
      <div id="pagination-controls">
        <button id="prevPageBtn" class="popup-nav-btn" ${!hasPrev ? 'disabled' : ''}><i class="fas fa-chevron-left"></i> Newer</button>
        <button id="nextPageBtn" class="popup-nav-btn" ${!hasNext ? 'disabled' : ''}>Older <i class="fas fa-chevron-right"></i></button>
      </div>
    `;

    popup.innerHTML = `
      <button class="popup-close-btn" id="popupCloseBtn">✕</button>
      <div class="popup-content">
        ${title}
        ${canvasHtml}
      </div>
    `;

    setTimeout(() => {
      const ctx = document.getElementById(canvasId).getContext('2d');
      const chartData = {
        datasets: pageData.map((m, i) => {
          // Sensor interval in minutes; 0 or missing (older measurements) counts as 1 minute.
          // Reading n was taken at minute 1 + n * interval, so a 5-minute measurement is drawn at its real length.
          const interval = m.interval > 0 ? m.interval : 1;
          const minuteOf = n => 1 + n * interval;
          // null = faulty reading that was left out; Chart.js draws a gap there
          const valid = m.co2array.filter(v => v !== null);
          const avg = valid.reduce((a, b) => a + b, 0) / valid.length;
          const grayValue = Math.floor((i / (pageData.length - 1 || 1)) * 195);
          const color = `rgb(${grayValue}, ${grayValue}, ${grayValue})`;
          const date = new Date(Number(m.startTime));
          const formattedDate = `${String(date.getDate()).padStart(2, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${date.getFullYear()} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
          const label = `Ø ${Math.round(avg)} ppm CO₂ @ ${formattedDate}` + (interval > 1 ? ` · every ${interval} min` : '');

          return {
            label: label,
            data: m.co2array.map((v, n) => ({ x: minuteOf(n), y: v })),
            borderColor: color,
            backgroundColor: color,
            fill: false,
            tension: 0.3,
            pointRadius: 2,
            hidden: false,
            ventilation: m.ventilation,
            openwindows: m.openwindows,
            customnotes: m.customnotes,
            excludedMinutes: m.co2array.flatMap((v, n) => (v === null ? [minuteOf(n)] : []))
          };
        })
      };

      // End the x axis at the last reading instead of the next round number
      const lastMinute = Math.max(1, ...chartData.datasets.map(d => d.data.length ? d.data[d.data.length - 1].x : 1));

      const chartOptions = {
        responsive: true,
        maintainAspectRatio: false,
        scales: {
          y: {
            title: { display: true, text: 'CO₂ (ppm)' },
            beginAtZero: false,
            min: 400
          },
          x: {
            type: 'linear',
            min: 1,
            max: lastMinute,
            ticks: { precision: 0 },
            title: { display: true, text: 'Minute of Measurement' }
          }
        },
        plugins: {
          legend: { display: false },
          tooltip: { callbacks: { title: items => `Minute ${items[0].parsed.x}` } },
          /*tooltip: {
            mode: 'nearest',  // The mode that triggers tooltips (can be 'nearest', 'index', 'dataset', etc.)
            intersect: false, // This ensures tooltips show when hovering close to a line (even if you’re not directly over a point)
            axis: 'xy', // You can use 'x', 'y', or 'xy' depending on how you want the tooltip to interact with axis
            distance: 3 // Adjust this number to control how far you can hover from the line to trigger the tooltip
          }*/
        },
        layout: {
          padding: { right: 20 }
        },
        font: {
          family: "'Titillium Web', system-ui, sans-serif"
        }
      };

      if (window.co2Chart) {
        window.co2Chart.destroy();
      }

      const chart = new Chart(ctx, {
        type: 'line',
        data: chartData,
        options: chartOptions
      });
      window.co2Chart = chart;

      // Build legend above pagination
      const legendContainer = document.createElement('div');
      legendContainer.style.margin = '1px 0';

let activeTooltip = null;

chartData.datasets.forEach((dataset, index) => {
  const legendItem = document.createElement('div');
  legendItem.style.fontSize = '13px';
  legendItem.style.marginBottom = '4px';
  legendItem.style.cursor = 'pointer';
  legendItem.style.display = 'flex';
  legendItem.style.alignItems = 'center';

  const colorBox = document.createElement('span');
  colorBox.style.display = 'inline-block';
  colorBox.style.width = '12px';
  colorBox.style.height = '12px';
  colorBox.style.borderRadius = '3px';
  colorBox.style.marginRight = '6px';
  colorBox.style.flexShrink = '0';
  colorBox.style.backgroundColor = dataset.borderColor;

  const labelSpan = document.createElement('span');
  labelSpan.textContent = dataset.label;
  labelSpan.style.marginRight = '8px';

  const infoIcon = document.createElement('span');
  infoIcon.textContent = 'ℹ'; // Unicode info symbol
  infoIcon.style.marginLeft = '6px';
  infoIcon.style.fontSize = '13px';
  infoIcon.style.cursor = 'pointer';
  
const tooltipText = `
  <strong>Open Windows:</strong> ${dataset.openwindows || 'N/A'}<br>
  <strong>Ventilation:</strong> ${dataset.ventilation || 'N/A'}<br>
  <strong>Notes:</strong> ${dataset.customnotes || 'N/A'}
`;

  const tooltip = document.createElement('div');
  tooltip.innerHTML = tooltipText;
  tooltip.style.position = 'absolute';
  tooltip.style.background = '#fff';
  tooltip.style.border = '1px solid rgba(0,0,0,0.09)';
  tooltip.style.padding = '8px 12px';
  tooltip.style.fontSize = '12px';
  tooltip.style.borderRadius = '10px';
  tooltip.style.boxShadow = '0 4px 16px rgba(0,0,0,0.12)';
  tooltip.style.zIndex = '1000';
  tooltip.style.display = 'none';

  document.body.appendChild(tooltip);

  infoIcon.addEventListener('click', (e) => {
    e.stopPropagation(); // Don't toggle the chart line

    // Hide existing tooltip
    if (activeTooltip && activeTooltip !== tooltip) {
      activeTooltip.style.display = 'none';
    }

    const rect = infoIcon.getBoundingClientRect();
    tooltip.style.left = `${rect.left}px`;
    tooltip.style.top = `${rect.bottom + window.scrollY + 4}px`;
    tooltip.style.display = 'block';

    activeTooltip = tooltip;
  });

  legendItem.appendChild(colorBox);
  legendItem.appendChild(labelSpan);
  legendItem.appendChild(infoIcon);

    // Add the click event only to the text part (labelSpan)
  labelSpan.addEventListener('click', () => {
    const meta = chart.getDatasetMeta(index);
    const isHidden = meta.hidden === null ? chart.data.datasets[index].hidden : meta.hidden;
    meta.hidden = !isHidden;
    chart.update();

    // Toggle strike-through
    labelSpan.style.textDecoration = !isHidden ? 'line-through' : 'none';
    labelSpan.style.opacity = !isHidden ? '0.5' : '1';
  });

  legendContainer.appendChild(legendItem);

  // Say so when faulty readings were left out of this measurement
  const excluded = dataset.excludedMinutes;
  if (excluded.length) {
    const note = document.createElement('div');
    note.className = 'popup-excluded-note';
    const shown = excluded.slice(0, 5).join(', ') + (excluded.length > 5 ? ', …' : '');
    note.textContent = `⚠ ${excluded.length} faulty reading${excluded.length > 1 ? 's' : ''} above ` +
      `${MAX_VALID_PPM.toLocaleString('en-US')} ppm left out (minute${excluded.length > 1 ? 's' : ''} ${shown})`;
    legendContainer.appendChild(note);
  }
});

// Global click to close tooltip
document.addEventListener('click', (e) => {
  if (activeTooltip && !activeTooltip.contains(e.target)) {
    activeTooltip.style.display = 'none';
    activeTooltip = null;
  }
}, true);

      const popupContent = popup.querySelector('.popup-content');
      popupContent.appendChild(legendContainer);
      popupContent.insertAdjacentHTML('beforeend', paginationHtml);

      document.getElementById('popupCloseBtn')?.addEventListener('click', () => popup.remove());

      document.getElementById('prevPageBtn')?.addEventListener('click', () => {
        if (currentPage > 0) {
          currentPage--;
          renderPage();
        }
      });

      document.getElementById('nextPageBtn')?.addEventListener('click', () => {
        if (currentPage < Math.ceil(sortedMeasurements.length / pageSize) - 1) {
          currentPage++;
          renderPage();
        }
      });

    }, 0);
  }

  renderPage();
}






getAtlasConfig() {
  // IAQS mode: force the IAQS atlas + mapping (style1 dimensions 25x41)
  if (this.useIaqs) {
    return {
      atlas: `./images/marker-atlas_iaqs.png`,
      mapping: {
        blue:   { x: 0,  y: 0, width: 25, height: 41, anchorY: 41 },
        orange: { x: 25, y: 0, width: 25, height: 41, anchorY: 41 },
        red:    { x: 50, y: 0, width: 25, height: 41, anchorY: 41 }
      }
    };
  }

  // Existing behavior (Blue/Green + style1/style2)
  const useGreen = this.colorScheme === 'GreenYellowRed';
  const suffix = useGreen ? '_green' : '';

  if (this.markerStyle === 'style2') {
    return {
      atlas: `./images/marker-atlas2${suffix}.png`,
      mapping: {
        blue: { x: 0, y: 0, width: 32, height: 32, anchorY: 32 },
        brightblue: { x: 32, y: 0, width: 32, height: 32, anchorY: 32 },
        yellow: { x: 64, y: 0, width: 32, height: 32, anchorY: 32 },
        orange: { x: 96, y: 0, width: 32, height: 32, anchorY: 32 },
        red: { x: 128, y: 0, width: 32, height: 32, anchorY: 32 }
      }
    };
  }

  return {
    atlas: `./images/marker-atlas${suffix}.png`,
    mapping: {
      blue: { x: 0, y: 0, width: 25, height: 41, anchorY: 41 },
      brightblue: { x: 25, y: 0, width: 25, height: 41, anchorY: 41 },
      yellow: { x: 50, y: 0, width: 25, height: 41, anchorY: 41 },
      orange: { x: 75, y: 0, width: 25, height: 41, anchorY: 41 },
      red: { x: 100, y: 0, width: 25, height: 41, anchorY: 41 }
    }
  };
}

  iconNames = ['blue', 'brightblue', 'yellow', 'orange', 'red'];

  async initialize() {
    try {
      this.map = new maplibregl.Map({
        container: this.containerId,
        style: this.styleUrl,
        center: this.center,
        zoom: this.zoom,
        pitch: 0,
        bearing: 0,
        dragRotate: false
      });
    } catch (e) {
      const errorBody = JSON.parse(e.message);
      if (errorBody.type === 'webglcontextcreationerror') {
        throw new Error('This browser or device doesn\'t support WebGL');
      } else {
        throw new Error('An unknown issue occured while creating the map');
      }
    }

    this.map.dragRotate.disable();
    this.map.touchZoomRotate.disableRotation();
    this.map.keyboard.disableRotation();    
    this.map.on('moveend', () => this.updateURLFromMap());
    this.updateURLFromMap();
   
    this.createTooltipElement();

    await new Promise(resolve => {
      this.map.on('load', () => {
        this.addDeckOverlay();
        resolve();
      });
    });

    this.map.getCanvas().addEventListener('click', () => {
  if (!this.isHovering) {
    this.tooltipEl.style.display = 'none';

    // 🔽 Also remove the popup if it exists
    const existingPopup = document.getElementById('marker-popup');
    if (existingPopup) existingPopup.remove();

    // 🔽 Clear highlighted marker
    this.selectedMarker = null;
    this.highlightedMarkerId = null;
    this.renderCO2Markers(this.currentMarkerData); // or however you reapply the Deck.gl layers
  }
});

    // ⬇️ Re-render labels on zoom
    this.map.on('zoom', () => {
      
document.fonts.ready.then(() => {
this.renderTextLabels(this.currentMarkerData);
});
    });
  }

  createTooltipElement() {
    this.tooltipEl = document.createElement('div');
    Object.assign(this.tooltipEl.style, {
      position: 'absolute',
      pointerEvents: 'none',
      backgroundColor: 'rgba(0, 0, 0, 0.8)',
      color: '#fff',
      padding: '4px 8px',
      borderRadius: '4px',
      fontSize: '12px',
      zIndex: '10',
      display: 'none'
    });
    document.body.appendChild(this.tooltipEl);
  }

  addDeckOverlay() {
    this.deckOverlay = new deck.MapboxOverlay({
      interleaved: true,
      layers: [],
      getCursor: () => (this.isHovering ? 'pointer' : 'grab')
    });

    this.map.addControl(this.deckOverlay);
  }

  async renderCO2Markers(markerData) {
    this.currentMarkerData = markerData;

    const { atlas, mapping } = this.getAtlasConfig();

    try {
      await this.loadImageAsync(atlas);

      this.iconLayer = new deck.IconLayer({
        id: 'co2-icon-layer',
        data: markerData,
        pickable: true,
        iconAtlas: atlas,
        iconMapping: mapping,
        getIcon: d => d.icon,
        sizeScale: this.markerSize,
        getPosition: d => d.coordinates,
        getSize: 25,
        getColor: [255, 255, 255],
        onClick: ({ object }) => {
          if (object) {
            this.selectedMarker = object;
            this.updateHighlightLayer();
            this.showPopup(object);
          }
        },
        onHover: info => {
          this.isHovering = !!info.object;
        }
      });

      this.updateHighlightLayer();
      this.renderTextLabels(markerData);

    } catch (err) {
      console.error('Failed to load iconAtlas image:', atlas, err);
    }
  }

updateHighlightLayer() {
  if (!this.selectedMarker) {
    this.highlightLayer = null;
  } else {
    const highlightIcon = {
      ...this.selectedMarker // same icon, coordinates, etc.
    };

    this.highlightLayer = new deck.IconLayer({
      id: 'highlight-layer',
      data: [highlightIcon],
      iconAtlas: this.getAtlasConfig().atlas,
      iconMapping: this.getAtlasConfig().mapping,
      getIcon: d => d.icon,
      getPosition: d => d.coordinates,
      sizeScale: this.markerSize * 1.3, // slightly larger
      getSize: 25,
      pickable: false,
      parameters: {
        depthTest: false, // render on top
        blendEquation: 32774 // GL.FUNC_ADD
      }
    });
  }

  const layers = [this.iconLayer];
if (this.textLayer) layers.push(this.textLayer);         // Optional label
if (this.highlightLayer) layers.push(this.highlightLayer); // Draw highlight last

  this.deckOverlay.setProps({ layers });
}

  renderTextLabels(markerData) {
    const zoom = this.map.getZoom();
    const showLabels = this.enableLabels && this.map.getZoom() >= 15;
    const fontSize = this.labelSize;
    this.textLayer = showLabels ? new deck.TextLayer({
      id: 'text-layer',
      data: markerData,
      collisionEnabled: true,
      getPosition: d => d.coordinates,
      getText: d => d.nwrname || '',
      getSize: fontSize,
      getColor: [0, 0, 0, 255],
      getAngle: 0,
      getTextAnchor: 'middle',
      getAlignmentBaseline: 'top',
      fontFamily: '"Segoe UI", Roboto, "Helvetica Neue", "Arial", "sans-serif"',
      characterSet: 'auto',
      background: true,
  backgroundPadding: [3, 1], // [horizontal, vertical]
  getBackgroundColor: [255, 255, 255, 255] // light background with some transparency
    }) : null;

    const layers = [this.iconLayer];
    if (this.textLayer) layers.push(this.textLayer);
    if(this.deckOverlay)
{
    this.deckOverlay.setProps({ layers });
}



  }
}
