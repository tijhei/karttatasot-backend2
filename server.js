const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const turf = require('@turf/turf');
const db = require('./database');
const { initNavigation, getRoute } = require('./navigation');

const app = express();
const PORT = process.env.PORT || 8090;

// Enable CORS for all routes (useful if you ever test on web)
app.use(cors());

// 1. Serve static files (Create a "public" folder and put "finland.mbtiles" inside it)
app.use(express.static(path.join(__dirname, 'public')));

// Serve vector tiles from maastokartta_250k directory
app.use('/maastokartta_250k', express.static(path.join(__dirname, 'maastokartta_250k'), {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.pbf') || filePath.endsWith('.mvt')) {
      res.setHeader('Content-Type', 'application/x-protobuf');
      // If your vector tiles are gzipped (common with some tile generators), uncomment the line below:
      res.setHeader('Content-Encoding', 'gzip');
    }
  }
}));

// Initialize Navigation Engine
initNavigation();

// Helper to geocode place names to coordinates (Biased to Finland and Åland)
async function geocode(query) {
  // Check if query is coordinates (e.g. "60.123, 24.456")
  const coordsMatch = query.match(/^\s*(-?\d+(\.\d+)?)\s*,\s*(-?\d+(\.\d+)?)\s*$/);
  if (coordsMatch) {
    return { lat: parseFloat(coordsMatch[1]), lon: parseFloat(coordsMatch[3]) };
  }

  const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(query)}&format=json&limit=1&countrycodes=fi,ax`;
  const res = await fetch(url, { headers: { 'User-Agent': 'KarttatasotApp/1.0' } });
  const data = await res.json();
  if (data && data.length > 0) {
    return { lat: parseFloat(data[0].lat), lon: parseFloat(data[0].lon) };
  }
  throw new Error(`Location not found: ${query}`);
}

// Navigation Route Endpoint
app.get('/api/route', async (req, res) => {
  try {
    const { from, to } = req.query;
    const minDepth = parseFloat(req.query.minDepth) || 0;
    if (!from || !to) return res.status(400).json({ error: "Missing 'from' or 'to' query parameters" });

    const startCoords = await geocode(from);
    const endCoords = await geocode(to);

    const route = getRoute(startCoords.lat, startCoords.lon, endCoords.lat, endCoords.lon, minDepth);
    res.json(route);
  } catch (err) {
    console.error("Routing error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// 2. API Endpoint to proxy and aggregate AIS data
app.get('/api/ais', async (req, res) => {
  try {
    console.log('Fetching AIS data from Digitrafic...');
    // Fetch vessels and locations concurrently
    const [vesselsRes, locationsRes] = await Promise.all([
      fetch('https://meri.digitraffic.fi/api/ais/v1/vessels'),
      fetch('https://meri.digitraffic.fi/api/ais/v1/locations')
    ]);
    
    const vesselsData = await vesselsRes.json();
    const locationsData = await locationsRes.json();

    const vesselsArr = vesselsData.features || vesselsData;
    const locationsArr = locationsData.features || locationsData;

    // Map vessels by MMSI for fast lookup
    const vesselMap = new Map();
    for (const v of vesselsArr) {
      const props = v.properties || v;
      if (props.mmsi) vesselMap.set(props.mmsi, props);
    }

    // Build GeoJSON features
    const features = [];
    for (const loc of locationsArr) {
      const props = loc.properties || loc;
      const lon = loc.geometry?.coordinates[0] ?? loc.lon ?? loc.longitude;
      const lat = loc.geometry?.coordinates[1] ?? loc.lat ?? loc.latitude;
       
      if (props.mmsi && lon !== undefined && lat !== undefined) {
        const vData = vesselMap.get(props.mmsi) || {};
        const heading = (props.heading !== undefined && props.heading !== 511) ? props.heading : props.cog;
        const validHeading = typeof heading === 'number' ? heading : 0;

        features.push({
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [lon, lat] },
          properties: {
            mmsi: props.mmsi,
            name: vData.name || 'Unknown',
            destination: vData.destination || 'Unknown',
            sog: props.sog ?? 'N/A',
            cog: props.cog ?? 'N/A',
            heading: props.heading !== 511 ? props.heading : 'N/A',
            callSign: vData.callSign ?? 'N/A',
            iconRotate: validHeading
          }
        });
      }
    }

    // Send formatted data back to the mobile app
    res.json({ type: 'FeatureCollection', features });
  } catch (error) {
    console.error("Error fetching or processing AIS data:", error);
    res.status(500).json({ error: 'Failed to fetch AIS data' });
  }
});

// 3. API Endpoint to fetch and serve Lipas POIs (Sports Sites)
const LIPAS_CACHE_FILE = path.join(__dirname, 'lipas_pois.json');
let lipasPOIs = { type: 'FeatureCollection', features: [] };

async function fetchLipasPOIs() {
  try {
    console.log('Fetching Lipas POIs from API...');
    let features = [];
    let page = 1;
    let hasMore = true;

    // Only fetch water/boating related categories to save bandwidth
    const targetTypeCodes = [
      3210, 3220, 3230, 3240, // Swimming & Beaches
      113, 201, 202, 203, 204, 206, 207, // Harbours, Docks, Landing & Fishing
      4451, 4452, // Water routes
      5110, 5120, 5130, 5140, 5150, // Water sports
      103, 106, 107, 111, 112 // Recreation & Nature areas
    ];
    // Formats as type-codes=113,201,202... which is standard for Swagger arrays
    const typeQuery = `type-codes=${targetTypeCodes.join(',')}`;

    // Loop through pages (reduce page-size to 100 to avoid API 400 limits, increase loop to 100 pages)
    while (hasMore && page <= 500) {
      const queryUrl = `https://api.lipas.fi/v2/sports-sites?page=${page}&pageSize=100&statuses=active&${typeQuery}`;
      console.log(`Querying Lipas API: ${queryUrl}`);
      const res = await fetch(queryUrl, { headers: { 'User-Agent': 'KarttatasotApp/1.0' } });
      if (!res.ok) {
        console.error(`Lipas API error: ${res.status}`);
        break;
      }
      const data = await res.json();
      
      if (data && data.items && data.items.length > 0) {
        data.items.forEach(site => {
          if (site.location && site.location.geometries && site.location.geometries.features) {
            site.location.geometries.features.forEach(feat => {
               let pointGeom = feat.geometry;
               // Convert polygons to points for simpler rendering as map markers
               if (feat.geometry.type !== 'Point') {
                 try {
                   const center = turf.centroid(feat);
                   pointGeom = center.geometry;
                 } catch (e) {
                   // Fallback to original geometry if centroid calculation fails
                 }
               }
               features.push({
                 type: 'Feature',
                 geometry: pointGeom,
                 properties: {
                   lipasId: site['lipas-id'],
                   name: site.name,
                   typeCode: site.type?.['type-code'],
                   email: site.email,
                   www: site.www,
                   phoneNumber: site['phone-number']
                 }
               });
            });
          }
        });
        page++;
      } else {
        hasMore = false;
      }
    }
    
    lipasPOIs = {
      type: 'FeatureCollection',
      features
    };
    
    // Save the result to a local cache file
    fs.writeFileSync(LIPAS_CACHE_FILE, JSON.stringify(lipasPOIs), 'utf8');
    console.log(`Successfully fetched and cached ${features.length} POI features from Lipas.`);
  } catch (error) {
    console.error('Error fetching Lipas POIs:', error);
  }
}

async function initLipasPOIs() {
  if (fs.existsSync(LIPAS_CACHE_FILE)) {
    try {
      console.log('Loading Lipas POIs from local cache file...');
      lipasPOIs = JSON.parse(fs.readFileSync(LIPAS_CACHE_FILE, 'utf8'));
      console.log(`Successfully loaded ${lipasPOIs.features.length} POI features from cache.`);
      return; // Skip fetching if the cache is found and valid
    } catch (err) {
      console.error('Error reading Lipas cache, fetching from API instead:', err);
    }
  }
  await fetchLipasPOIs();
}

// Initial fetch
initLipasPOIs();
// Update daily (24 hours)
setInterval(fetchLipasPOIs, 24 * 60 * 60 * 1000);

app.get('/api/pois', (req, res) => {
  res.json(lipasPOIs);
});

// 4. API Endpoint for Explore page data
app.get('/api/explore', (req, res) => {
  db.all('SELECT * FROM explore_spots', [], (err, rows) => {
    if (err) {
      return res.status(500).json({ error: err.message });
    }

    // Group by category
    const categories = {};
    rows.forEach(spot => {
      if (!categories[spot.category]) categories[spot.category] = [];
      categories[spot.category].push({
        id: spot.id,
        title: spot.title,
        subtitle: spot.subtitle,
        bgColor: spot.color,
        titleColor: "white",
        subColor: "white"
      });
    });

    const sections = Object.keys(categories).map(cat => {
      let heading = cat;
      if (cat === 'Restaurant') heading = '🍽️ Seaside Restaurants';
      else if (cat === 'Swimming') heading = '🏊 Swimming & Beaches';

      return {
        id: cat.toLowerCase(),
        heading: heading,
        items: categories[cat]
      };
    });

    res.json({
      title: "Explore",
      subtitle: "Discover Finland's Waterways",
      sections: sections
    });
  });
});

// 5. API Endpoint for Profile page data
app.get('/api/profile', (req, res) => {
  db.get('SELECT * FROM users WHERE id = 1', (err, row) => {
    if (err) return res.status(500).json({ error: err.message });
    if (!row) return res.status(404).json({ error: "User not found" });

    const initials = row.name ? row.name.split(' ').map(n => n[0]).join('').toUpperCase() : "U";

    res.json({
      initials: initials,
      name: row.name,
      bio: row.bio,
      stats: [
        { label: "Saved", value: row.saved_spots_count.toString() },
        { label: "Trips", value: row.trips_count.toString() },
        { label: "N. Miles", value: row.n_miles.toString() }
      ],
      menuItems: [
        { icon: "📍", text: "My Saved Places" },
        { icon: "🗺️", text: "My Planned Trips" },
        { icon: "⚙️", text: "Preferences" }
      ]
    });
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Backend server running at http://0.0.0.0:${PORT}`);
  console.log(`Make sure to place 'finland.mbtiles' in the '${path.join(__dirname, 'public')}' directory.`);
});