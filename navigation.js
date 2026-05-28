const fs = require('fs');
const path = require('path');
//const fetch = require('node-fetch');
const turf = require('@turf/turf');
const createGraph = require('ngraph.graph');
const pathFinder = require('ngraph.path');
const kdTree = require('kd-tree-javascript').kdTree;

const WFS_URL =
  'https://avoinapi.vaylapilvi.fi/vaylatiedot/ows?' +
  'service=WFS&version=1.0.0&request=GetFeature' +
  '&typeName=vesivaylatiedot:navigointilinjat_uusi' +
  '&outputFormat=application/json' +
  '&srsName=EPSG:4326';

  const CACHE_FILE = path.join(__dirname, 'navigointilinjat.json');

let graph = null;
let nodesMap = new Map(); // 'lon,lat' -> id
let coordinatesArray = []; // for finding nearest nodes
let tree = null;

const NODE_MERGE_DISTANCE_KM = 0.03; // 30 meters

async function downloadData() {
  console.log('Downloading navigation data...');
  const res = await fetch(WFS_URL);
  const data = await res.json();
  fs.writeFileSync(CACHE_FILE, JSON.stringify(data));
  return data;
}

function stitchNearbyNodes(maxDistKm = 0.05) {
  console.log('Stitching nearby nodes...');

  let stitched = 0;

  for (let i = 0; i < coordinatesArray.length; i++) {
    const nodeA = coordinatesArray[i];

    const nearby = tree.nearest(nodeA, 10);

    for (const [nodeB] of nearby) {
      if (nodeA.id === nodeB.id) continue;

      const dist = turf.distance(
        turf.point([nodeA.lon, nodeA.lat]),
        turf.point([nodeB.lon, nodeB.lat]),
        { units: 'kilometers' }
      );

      if (dist <= maxDistKm) {
        const existing = graph.getLink(nodeA.id, nodeB.id);

        if (!existing) {
          graph.addLink(nodeA.id, nodeB.id, { weight: dist, depth: null });
          graph.addLink(nodeB.id, nodeA.id, { weight: dist, depth: null });
          stitched++;
        }
      }
    }
  }

  console.log(`Stitched ${stitched} node connections.`);
}

function buildGraph(geoJson) {
  console.log('Building navigation graph...');
  graph = createGraph();
  nodesMap = new Map();
  coordinatesArray = [];
  
  let nodeIdCounter = 0;

  function getNodeId(coord) {
    const nearest = tree
      ? tree.nearest({ lon: coord[0], lat: coord[1] }, 1)
      : [];

    if (nearest.length > 0) {
      const nearestNode = nearest[0][0];
      const dist = turf.distance(
        turf.point([coord[0], coord[1]]),
        turf.point([nearestNode.lon, nearestNode.lat]),
        { units: 'kilometers' }
      );

      if (dist < NODE_MERGE_DISTANCE_KM) {
        return nearestNode.id;
      }
    }

    const id = nodeIdCounter++;

    const nodeData = {
      id,
      lon: coord[0],
      lat: coord[1]
    };

    graph.addNode(id, nodeData);

    coordinatesArray.push(nodeData);

    return id;
  }

  const features = geoJson.features || [];
  features.forEach(feature => {
    if (feature.geometry && (feature.geometry.type === 'LineString' || feature.geometry.type === 'MultiLineString')) {
      const props = feature.properties || {};
      const rawDepth = props.haraussyvyys || props.kulkusyvyys || props.KULKUSYVYYS || props.SYVYYS || props.syvyys;
      const depth = rawDepth ? parseFloat(rawDepth) : null;

      const lines = feature.geometry.type === 'LineString' 
        ? [feature.geometry.coordinates] 
        : feature.geometry.coordinates;

      lines.forEach(coords => {
        for (let i = 0; i < coords.length - 1; i++) {
          const p1 = coords[i];
          const p2 = coords[i + 1];
          const id1 = getNodeId(p1);
          const id2 = getNodeId(p2);

          const dist = turf.distance(turf.point(p1), turf.point(p2), { units: 'kilometers' });
          
          // Add undirected edges
          graph.addLink(id1, id2, { weight: dist, depth });
          graph.addLink(id2, id1, { weight: dist, depth });
        }
      });
    }
  });

  const distanceFunc = (a, b) => {
    const dx = a.lon - b.lon;
    const dy = a.lat - b.lat;
    return dx * dx + dy * dy;
  };

  tree = new kdTree(coordinatesArray, distanceFunc, ["lon", "lat"]);

  stitchNearbyNodes(0.05);

  console.log(`Graph built with ${nodeIdCounter} nodes.`);
}

async function initNavigation() {
  try {
    let data;
    if (fs.existsSync(CACHE_FILE)) {
      console.log('Loading navigation data from cache...');
      data = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    } else {
      data = await downloadData();
    }
    buildGraph(data);
  } catch (error) {
    console.error('Failed to init navigation:', error);
  }
}

function findNearestNode(lon, lat) {
  if (!tree) return null;

  const nearest = tree.nearest({ lon, lat }, 5);

  console.log('\nSEARCHING NEAREST NODE');
  console.log('Input:', lon, lat);

  nearest.forEach(([node, dist], i) => {
    const realDist = turf.distance(
      turf.point([lon, lat]),
      turf.point([node.lon, node.lat]),
      { units: 'kilometers' }
    );

    console.log(
      i,
      'Node:',
      node.id,
      node.lon,
      node.lat,
      'KD dist:',
      dist,
      'Real km:',
      realDist
    );
  });

  return nearest[0][0].id;
}

function getRoute(startLat, startLon, endLat, endLon, minDepth = 0) {
  if (!graph) {
    throw new Error('Navigation engine not initialized yet.');
  }

  const startId = findNearestNode(startLon, startLat);
  const endId = findNearestNode(endLon, endLat);

  if (startId === null || endId === null) {
    throw new Error('Could not find nearest nodes on the waterways.');
  }

  if (startId === endId) {
    return {
      geojson: null,
      instructions: [
        { text: 'Start and destination resolve to the same navigation node. Try more precise coordinates.', distance: 0 }
      ]
    };
  }

  // Instantiate pathfinder locally so it's safely isolated per request with dynamic depths
  const pathfinder = pathFinder.aStar(graph, {
    distance(fromNode, toNode, link) {
      if (link.data && link.data.depth !== null && link.data.depth < minDepth) {
        return 1e9; // extremely high penalty weight to avoid this path
      }
      return link.data.weight;
    },
    heuristic(fromNode, toNode) {
      return turf.distance(turf.point([fromNode.data.lon, fromNode.data.lat]), turf.point([toNode.data.lon, toNode.data.lat]), { units: 'kilometers' });
    }
  });

  const pathResult = pathfinder.find(startId, endId);

  if (!pathResult || pathResult.length < 2) {
    return {
      geojson: null,
      instructions: [
        { text: 'No navigable route found between these points.', distance: 0 }
      ]
    };
  }
  
  // ngraph.path returns path from target to source
  if (pathResult.length && pathResult[0].id !== startId) {
    pathResult.reverse();
  }

  

  if (pathResult.length === 0) {
    return { path: null, instructions: ['No route found.'] };
  }

  // Safety check: verify that the found route hasn't been forced through blocked waterways
  let isValid = true;
  for (let i = 0; i < pathResult.length - 1; i++) {
    const link = graph.getLink(pathResult[i].id, pathResult[i + 1].id);
    if (link && link.data && link.data.depth !== null && link.data.depth < minDepth) {
      isValid = false;
      break;
    }
  }

  if (!isValid) {
    return { geojson: null, instructions: [{ text: `No navigable route found with a minimum depth of ${minDepth}m.`, distance: 0 }] };
  }

  const coords = pathResult.map(n => [n.data.lon, n.data.lat]);
  
  let geojson = null;
  if (coords.length >= 2) {
    geojson = {
      type: 'Feature',
      geometry: { type: 'LineString', coordinates: coords },
      properties: {}
    };
  }

  const instructions = generateInstructions(coords);

  return { geojson, instructions };
}

function generateInstructions(coords) {
  const instructions = [];

  if (coords.length < 2) {
    instructions.push({
      text: 'Route is too short or could not be resolved properly.',
      distance: 0
    });
    return instructions;
  }

  let currentDist = 0;
  let lastHeading = null;

  for (let i = 0; i < coords.length - 1; i++) {
    const p1 = turf.point(coords[i]);
    const p2 = turf.point(coords[i+1]);
    const dist = turf.distance(p1, p2, { units: 'nauticalmiles' });
    const heading = turf.bearing(p1, p2);

    currentDist += dist;

    if (lastHeading !== null) {
      let turn = heading - lastHeading;
      if (turn > 180) turn -= 360;
      if (turn < -180) turn += 360;

      if (Math.abs(turn) > 20) {
        // significant turn
        instructions.push({
          text: `Continue ${currentDist.toFixed(1)} NM, then ${turn > 0 ? 'turn Starboard (Right)' : 'turn Port (Left)'}.`,
          distance: currentDist
        });
        currentDist = 0; // reset distance for next leg
      }
    }
    
    lastHeading = heading;
  }

  if (currentDist > 0) {
    instructions.push({
      text: `Continue ${currentDist.toFixed(1)} NM to destination.`,
      distance: currentDist
    });
  }

  return instructions;
}

module.exports = { initNavigation, getRoute };