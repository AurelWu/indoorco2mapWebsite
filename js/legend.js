// legend.js

const normal = {
  BlueYellowRed: {
    colors: ['#00008b', '#add8e6', '#cdc134', '#ffa500', '#ff0000'],
    labels: ['<600ppm', '600-799ppm', '800-999ppm', '1000-1199ppm', '≥1200ppm']
  },
  GreenYellowRed: {
    colors: ['#006400', '#90ee90', '#cdc134', '#ffa500', '#ff0000'],
    labels: ['<600ppm', '600-799ppm', '800-999ppm', '1000-1199ppm', '≥1200ppm']
  }
};

// IAQS mode: named categories + ppm range on a second line
const iaqs = {
  items: [
    { color: '#648eff', title: 'Good (10-8)',      sub: '≤ 800 ppm' },
    { color: '#ffb000', title: 'Moderate (7-4)',  sub: '801–1400 ppm' },
    { color: '#ff190c', title: 'Unhealthy (3-0)', sub: '> 1400 ppm' }
  ]
};

export function createLegend() {
  //bindExternalIaqsTriggers();
  const legend = document.getElementById('legend');
  const toggleButton = document.getElementById('legend-toggle');
  toggleButton.addEventListener('click', () => {
    // Collapsed hides the colour key and the GO IAQS toggle (see #legend.collapsed in styles.css), so on phones
    // only the small "Legend" button is left and it doesn't get in the way of the chart popup
    const collapsed = legend.classList.toggle('collapsed');
    toggleButton.innerHTML = collapsed
      ? '<i class="fas fa-chevron-right"></i> Legend'
      : '<i class="fas fa-chevron-down"></i> Legend';
  });
}

export function renderLegend(colorScheme, useIaqsMode) {
  const legendContent = document.getElementById('legend-content');
  legendContent.innerHTML = '';

  if (useIaqsMode) {
    // Optional compact header
    if (iaqs.header) {
      const header = document.createElement('div');
      header.className = 'legend-header';
      header.textContent = iaqs.header;
      legendContent.appendChild(header);
    }

    for (const item of iaqs.items) {
      const legendItem = document.createElement('div');
      legendItem.className = 'legend-item';

      const colorBox = document.createElement('span');
      colorBox.className = 'legend-color';
      colorBox.style.backgroundColor = item.color;

      const labelWrap = document.createElement('div');
      labelWrap.className = 'legend-label';

      const title = document.createElement('div');
      title.className = 'legend-title';
      title.textContent = item.title;

      const sub = document.createElement('div');
      sub.className = 'legend-sub';
      sub.textContent = item.sub;

      labelWrap.appendChild(title);
      labelWrap.appendChild(sub);

      legendItem.appendChild(colorBox);
      legendItem.appendChild(labelWrap);
      legendContent.appendChild(legendItem);
    }

    return;
  }

  // Normal mode: keep your existing compact single-line labels
  const mode = normal[colorScheme] ?? normal.BlueYellowRed;

  for (let i = 0; i < mode.labels.length; i++) {
    const legendItem = document.createElement('div');
    legendItem.className = 'legend-item';

    const colorBox = document.createElement('span');
    colorBox.className = 'legend-color';
    colorBox.style.backgroundColor = mode.colors[i];

    const label = document.createElement('span');
    label.className = 'legend-normal-label';
    label.textContent = mode.labels[i];

    legendItem.appendChild(colorBox);
    legendItem.appendChild(label);
    legendContent.appendChild(legendItem);
  }
}



