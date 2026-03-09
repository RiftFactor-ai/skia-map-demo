import React, { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  SafeAreaView,
  StatusBar,
  Animated,
} from 'react-native';
import {
  Canvas,
  Image as SkiaImage,
  Path as SkiaPath,
  Skia,
  Circle,
  Group,
  rect,
} from '@shopify/react-native-skia';
import {
  Gesture,
  GestureDetector,
  GestureHandlerRootView,
} from 'react-native-gesture-handler';
import {
  useSharedValue,
  useDerivedValue,
  runOnJS,
  withDecay,
} from 'react-native-reanimated';

// ─── Types ───────────────────────────────────────────────────────────────────

interface LatLng {
  lat: number;
  lng: number;
}

interface Point {
  x: number;
  y: number;
}

interface TileCoord {
  x: number;
  y: number;
  z: number;
}

interface MapMarker {
  id: string;
  position: LatLng;
  color?: string;
  size?: number;
  label?: string;
}

interface MapPolygon {
  id: string;
  coordinates: LatLng[];
  fillColor?: string;
  strokeColor?: string;
  strokeWidth?: number;
}

// ─── RiftFactor Theme ────────────────────────────────────────────────────────

const RF = {
  red: '#EF4444',
  orange: '#F97316',
  bg: '#0A0A0A',
  bgCard: '#1A1A1A',
  bgGlass: 'rgba(10, 10, 10, 0.85)',
  surface: '#18181B',
  border: '#2A2A2A',
  text: '#FAFAFA',
  textMuted: '#A1A1AA',
  textDim: '#71717A',
  green: '#22C55E',
  cyan: '#06B6D4',
  purple: '#A855F7',
};

// ─── Tile Providers ──────────────────────────────────────────────────────────

const TileProviders = {
  dark: {
    urlTemplate: 'https://basemaps.cartocdn.com/dark_all/{z}/{x}/{y}@2x.png',
    tileSize: 256, minZoom: 1, maxZoom: 19,
  },
  light: {
    urlTemplate: 'https://basemaps.cartocdn.com/light_all/{z}/{x}/{y}@2x.png',
    tileSize: 256, minZoom: 1, maxZoom: 19,
  },
  voyager: {
    urlTemplate: 'https://basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}@2x.png',
    tileSize: 256, minZoom: 1, maxZoom: 19,
  },
};

// ─── Projection Utils ────────────────────────────────────────────────────────

const TILE_SIZE = 256;

function latLngToPixel(latLng: LatLng, zoom: number): Point {
  const scale = Math.pow(2, zoom) * TILE_SIZE;
  const x = ((latLng.lng + 180) / 360) * scale;
  const sinLat = Math.sin((latLng.lat * Math.PI) / 180);
  const y = (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * scale;
  return { x, y };
}

function pixelToLatLng(pixel: Point, zoom: number): LatLng {
  const scale = Math.pow(2, zoom) * TILE_SIZE;
  const lng = (pixel.x / scale) * 360 - 180;
  const n = Math.PI - (2 * Math.PI * pixel.y) / scale;
  const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  return { lat, lng };
}

function getVisibleTiles(center: LatLng, zoom: number, width: number, height: number, buffer = 1): TileCoord[] {
  const z = Math.floor(zoom);
  const maxTile = Math.pow(2, z) - 1;
  const cp = latLngToPixel(center, z);
  const minTileX = Math.max(0, Math.floor((cp.x - width / 2) / TILE_SIZE) - buffer);
  const minTileY = Math.max(0, Math.floor((cp.y - height / 2) / TILE_SIZE) - buffer);
  const maxTileX = Math.min(maxTile, Math.floor((cp.x + width / 2) / TILE_SIZE) + buffer);
  const maxTileY = Math.min(maxTile, Math.floor((cp.y + height / 2) / TILE_SIZE) + buffer);
  const tiles: TileCoord[] = [];
  for (let x = minTileX; x <= maxTileX; x++)
    for (let y = minTileY; y <= maxTileY; y++)
      tiles.push({ x, y, z });
  return tiles;
}

function getTileUrl(template: string, coord: TileCoord): string {
  return template.replace('{z}', String(coord.z)).replace('{x}', String(coord.x)).replace('{y}', String(coord.y));
}

function clampZoom(zoom: number, min = 1, max = 19): number {
  return Math.max(min, Math.min(max, zoom));
}

// ─── LRU Cache ───────────────────────────────────────────────────────────────

class LRUCache<K, V> {
  private map = new Map<K, V>();
  private readonly maxSize: number;
  private readonly onEvict?: (key: K, value: V) => void;

  constructor(maxSize = 200, onEvict?: (key: K, value: V) => void) {
    this.maxSize = maxSize;
    this.onEvict = onEvict;
  }

  get(key: K): V | undefined {
    const value = this.map.get(key);
    if (value !== undefined) { this.map.delete(key); this.map.set(key, value); }
    return value;
  }

  set(key: K, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxSize) {
      const firstKey = this.map.keys().next().value;
      if (firstKey !== undefined) {
        const evicted = this.map.get(firstKey);
        this.map.delete(firstKey);
        if (evicted && this.onEvict) this.onEvict(firstKey, evicted);
      }
    }
    this.map.set(key, value);
  }

  clear(): void {
    if (this.onEvict) this.map.forEach((v, k) => this.onEvict!(k, v));
    this.map.clear();
  }

  get size(): number { return this.map.size; }
}

// ─── Tile Manager ────────────────────────────────────────────────────────────

type TileKey = string;
function tileKey(c: TileCoord): TileKey { return `${c.z}/${c.x}/${c.y}`; }

interface TileSource {
  urlTemplate: string;
  tileSize?: number;
  minZoom?: number;
  maxZoom?: number;
}

class TileManager {
  private cache: LRUCache<TileKey, any>;
  private loading = new Set<TileKey>();
  private failed = new Set<TileKey>();
  private source: TileSource;
  private onTileLoaded: (() => void) | null = null;

  constructor(source?: TileSource, onTileLoaded?: () => void) {
    this.source = source ?? TileProviders.dark;
    this.onTileLoaded = onTileLoaded ?? null;
    this.cache = new LRUCache<TileKey, any>(256, (_k, img) => { try { img.dispose(); } catch {} });
  }

  setSource(source: TileSource) {
    this.cache.clear(); this.loading.clear(); this.failed.clear();
    this.source = source;
  }

  getTile(coord: TileCoord): any | null {
    const key = tileKey(coord);
    const img = this.cache.get(key);
    if (img) return img;
    if (!this.loading.has(key) && !this.failed.has(key)) this.loadTile(coord);
    return null;
  }

  getFallbackTile(coord: TileCoord) {
    for (let dz = 1; dz <= 3; dz++) {
      const pZ = coord.z - dz;
      if (pZ < 0) break;
      const s = Math.pow(2, dz);
      const pKey = tileKey({ x: Math.floor(coord.x / s), y: Math.floor(coord.y / s), z: pZ });
      const img = this.cache.get(pKey);
      if (img) return { image: img, srcX: (coord.x % s) / s, srcY: (coord.y % s) / s, scale: s };
    }
    return null;
  }

  requestTiles(center: LatLng, zoom: number, w: number, h: number) {
    const tiles = getVisibleTiles(center, Math.floor(zoom), w, h, 2);
    for (const t of tiles) this.getTile(t);
  }

  get cacheSize() { return this.cache.size; }

  destroy() { this.cache.clear(); this.loading.clear(); this.failed.clear(); this.onTileLoaded = null; }

  private async loadTile(coord: TileCoord) {
    const key = tileKey(coord);
    if (this.loading.has(key)) return;
    this.loading.add(key);
    const url = getTileUrl(this.source.urlTemplate, coord);
    try {
      const data = await Skia.Data.fromURI(url);
      const image = Skia.Image.MakeImageFromEncoded(data);
      if (image) { this.cache.set(key, image); this.onTileLoaded?.(); }
      else await this.loadFetch(coord, key);
    } catch {
      try { await this.loadFetch(coord, key); }
      catch { this.failed.add(key); setTimeout(() => this.failed.delete(key), 5000); }
    } finally { this.loading.delete(key); }
  }

  private async loadFetch(coord: TileCoord, key: string) {
    const url = getTileUrl(this.source.urlTemplate, coord);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    const reader = new FileReader();
    return new Promise<void>((resolve, reject) => {
      reader.onload = () => {
        try {
          const b64 = (reader.result as string).split(',')[1];
          if (!b64) { reject(new Error('no base64')); return; }
          const data = Skia.Data.fromBase64(b64);
          const image = Skia.Image.MakeImageFromEncoded(data);
          if (image) { this.cache.set(key, image); this.onTileLoaded?.(); resolve(); }
          else { this.failed.add(key); reject(new Error('decode failed')); }
        } catch (e) { this.failed.add(key); reject(e); }
      };
      reader.onerror = () => { this.failed.add(key); reject(reader.error); };
      reader.readAsDataURL(blob);
    });
  }
}

// ─── Demo Data ───────────────────────────────────────────────────────────────

const NYC: LatLng = { lat: 40.7484, lng: -73.9857 };

const DEMO_MARKERS: MapMarker[] = [
  { id: 'empire', position: { lat: 40.7484, lng: -73.9857 }, color: RF.red, size: 10, label: 'Empire State' },
  { id: 'times', position: { lat: 40.7580, lng: -73.9855 }, color: RF.orange, size: 10, label: 'Times Square' },
  { id: 'central', position: { lat: 40.7527, lng: -73.9772 }, color: RF.green, size: 10, label: 'Grand Central' },
  { id: 'moma', position: { lat: 40.7614, lng: -73.9776 }, color: RF.cyan, size: 10, label: 'MoMA' },
  { id: 'brooklyn', position: { lat: 40.7061, lng: -73.9969 }, color: RF.purple, size: 10, label: 'Brooklyn Bridge' },
  { id: 'wtc', position: { lat: 40.7127, lng: -74.0134 }, color: RF.red, size: 10, label: 'One WTC' },
];

const DEMO_POLYGON: MapPolygon = {
  id: 'midtown',
  coordinates: [
    { lat: 40.7580, lng: -73.9920 },
    { lat: 40.7620, lng: -73.9730 },
    { lat: 40.7480, lng: -73.9700 },
    { lat: 40.7440, lng: -73.9890 },
  ],
  fillColor: 'rgba(239, 68, 68, 0.15)',
  strokeColor: RF.red,
  strokeWidth: 2,
};

// ─── Main App ────────────────────────────────────────────────────────────────

export default function App() {
  const [markers, setMarkers] = useState<MapMarker[]>(DEMO_MARKERS);
  const [polygonPoints, setPolygonPoints] = useState<LatLng[]>([]);
  const [polygons, setPolygons] = useState<MapPolygon[]>([DEMO_POLYGON]);
  const [drawMode, setDrawMode] = useState(false);
  const [tileProvider, setTileProvider] = useState<'dark' | 'light' | 'voyager'>('dark');
  const [tapCount, setTapCount] = useState(0);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const [renderTick, setRenderTick] = useState(0);

  // Pulse animation
  const pulseAnim = useRef(new Animated.Value(0.6)).current;
  useEffect(() => {
    Animated.loop(
      Animated.sequence([
        Animated.timing(pulseAnim, { toValue: 1, duration: 1500, useNativeDriver: true }),
        Animated.timing(pulseAnim, { toValue: 0.6, duration: 1500, useNativeDriver: true }),
      ]),
    ).start();
  }, []);

  const currentSource = TileProviders[tileProvider];

  // Camera
  const startCenter = NYC;
  const startZoom = 12;
  const offsetX = useSharedValue(0);
  const offsetY = useSharedValue(0);
  const zoomLevel = useSharedValue(startZoom);
  const cameraRef = useRef({ center: startCenter, zoom: startZoom });

  // Visual scale during pinch (resets to 1 after pinch ends and tiles reload)
  const pinchScale = useSharedValue(1);
  const focalX = useSharedValue(0);
  const focalY = useSharedValue(0);

  const transform = useDerivedValue(() => [
    { translateX: focalX.value },
    { translateY: focalY.value },
    { scale: pinchScale.value },
    { translateX: -focalX.value },
    { translateY: -focalY.value },
    { translateX: offsetX.value },
    { translateY: offsetY.value },
  ]);

  const tileManager = useMemo(() => {
    return new TileManager(currentSource, () => setRenderTick(t => t + 1));
  }, []);

  useEffect(() => {
    tileManager.setSource(currentSource);
    setRenderTick(t => t + 1);
  }, [tileProvider]);

  useEffect(() => () => tileManager.destroy(), []);

  const onLayout = useCallback((e: any) => {
    setSize({ width: e.nativeEvent.layout.width, height: e.nativeEvent.layout.height });
  }, []);

  const syncCamera = useCallback(() => {
    const w = sizeRef.current.width;
    const h = sizeRef.current.height;
    if (w === 0) return;
    const z = Math.floor(zoomLevel.value);
    const cp = latLngToPixel(startCenter, z);
    const newCenter = pixelToLatLng({ x: cp.x - offsetX.value, y: cp.y - offsetY.value }, z);
    cameraRef.current = { center: newCenter, zoom: zoomLevel.value };
    tileManager.requestTiles(newCenter, zoomLevel.value, w, h);
    setRenderTick(t => t + 1);
  }, [startCenter, tileManager]);

  // Gestures
  const panGesture = Gesture.Pan()
    .minDistance(8)
    .onChange(e => { offsetX.value += e.changeX; offsetY.value += e.changeY; })
    .onEnd(e => {
      offsetX.value = withDecay({ velocity: e.velocityX, deceleration: 0.997 });
      offsetY.value = withDecay({ velocity: e.velocityY, deceleration: 0.997 });
      runOnJS(syncCamera)();
    });

  const pinchStartZoom = useSharedValue(startZoom);
  const pinchGesture = Gesture.Pinch()
    .onBegin((e) => {
      pinchStartZoom.value = zoomLevel.value;
      focalX.value = e.focalX;
      focalY.value = e.focalY;
    })
    .onUpdate((e) => {
      // Visual scale on UI thread — instant feedback
      pinchScale.value = e.scale;
      // Track the actual zoom level
      zoomLevel.value = clampZoom(pinchStartZoom.value + Math.log2(e.scale), 1, 19);
    })
    .onEnd(() => {
      // Reset visual scale and reload tiles at new zoom
      pinchScale.value = 1;
      // Adjust offset for new zoom level
      offsetX.value = 0;
      offsetY.value = 0;
      runOnJS(syncCamera)();
    });

  const doubleTap = Gesture.Tap().numberOfTaps(2).maxDelay(200).onEnd(() => {
    zoomLevel.value = clampZoom(zoomLevel.value + 1, 1, 19);
    offsetX.value = 0; offsetY.value = 0;
    runOnJS(syncCamera)();
  });

  const handleTapJS = useCallback((x: number, y: number) => {
    const w = sizeRef.current.width;
    const h = sizeRef.current.height;
    if (w === 0) return;
    const z = Math.floor(zoomLevel.value);
    const cp = latLngToPixel(startCenter, z);
    const coord = pixelToLatLng({ x: cp.x + (x - w / 2) - offsetX.value, y: cp.y + (y - h / 2) - offsetY.value }, z);
    if (isNaN(coord.lat) || isNaN(coord.lng)) return;

    if (drawMode) {
      setPolygonPoints(prev => {
        const pts = [...prev, coord];
        if (pts.length >= 3) {
          setPolygons(p => [...p.filter(pp => pp.id !== 'user-drawing'), {
            id: 'user-drawing', coordinates: pts,
            fillColor: 'rgba(249, 115, 22, 0.2)', strokeColor: RF.orange, strokeWidth: 2.5,
          }]);
        }
        return pts;
      });
      setMarkers(prev => [...prev, { id: `v-${Date.now()}`, position: coord, color: RF.orange, size: 6 }]);
    } else {
      setMarkers(prev => [...prev, { id: `t-${Date.now()}`, position: coord, color: RF.red, size: 8 }]);
    }
    setTapCount(t => t + 1);
  }, [drawMode, startCenter]);

  const tapX = useSharedValue(0);
  const tapY = useSharedValue(0);
  const singleTap = Gesture.Tap().numberOfTaps(1).maxDuration(300)
    .onBegin(e => { tapX.value = e.x; tapY.value = e.y; })
    .onEnd((_e, ok) => { if (ok) runOnJS(handleTapJS)(tapX.value, tapY.value); });

  const composed = Gesture.Race(
    Gesture.Simultaneous(panGesture, pinchGesture),
    Gesture.Exclusive(doubleTap, singleTap),
  );

  // Render
  const renderTiles = () => {
    if (size.width === 0 || size.height === 0) return null;
    const z = Math.floor(cameraRef.current.zoom);
    const ip = latLngToPixel(startCenter, z);
    const tiles = getVisibleTiles(startCenter, z, size.width, size.height, 4);
    tileManager.requestTiles(cameraRef.current.center, cameraRef.current.zoom, size.width, size.height);

    return tiles.map(tile => {
      const sx = tile.x * TILE_SIZE - ip.x + size.width / 2;
      const sy = tile.y * TILE_SIZE - ip.y + size.height / 2;
      const image = tileManager.getTile(tile);
      if (image) {
        return <SkiaImage key={`${tile.z}/${tile.x}/${tile.y}`} image={image} x={sx} y={sy} width={TILE_SIZE} height={TILE_SIZE} fit="fill" />;
      }
      const fb = tileManager.getFallbackTile(tile);
      if (fb) {
        return (
          <Group key={`fb-${tile.z}/${tile.x}/${tile.y}`} clip={rect(sx, sy, TILE_SIZE, TILE_SIZE)}>
            <SkiaImage image={fb.image} x={sx - fb.srcX * TILE_SIZE * fb.scale} y={sy - fb.srcY * TILE_SIZE * fb.scale} width={TILE_SIZE * fb.scale} height={TILE_SIZE * fb.scale} fit="fill" />
          </Group>
        );
      }
      return null;
    });
  };

  const renderPolygons = () => {
    if (size.width === 0) return null;
    const z = Math.floor(cameraRef.current.zoom);
    const ip = latLngToPixel(startCenter, z);
    return polygons.map(poly => {
      if (poly.coordinates.length < 3) return null;
      const path = Skia.Path.Make();
      const pts = poly.coordinates.map(c => { const p = latLngToPixel(c, z); return { x: p.x - ip.x + size.width / 2, y: p.y - ip.y + size.height / 2 }; });
      path.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) path.lineTo(pts[i].x, pts[i].y);
      path.close();
      return (
        <Group key={poly.id}>
          <SkiaPath path={path} color={poly.fillColor ?? 'rgba(239,68,68,0.15)'} style="fill" />
          <SkiaPath path={path} color={poly.strokeColor ?? RF.red} style="stroke" strokeWidth={poly.strokeWidth ?? 2} />
        </Group>
      );
    });
  };

  const renderMarkers = () => {
    if (size.width === 0) return null;
    const z = Math.floor(cameraRef.current.zoom);
    const ip = latLngToPixel(startCenter, z);
    return markers.filter(m => !isNaN(m.position.lat) && !isNaN(m.position.lng)).map(m => {
      const p = latLngToPixel(m.position, z);
      const sx = p.x - ip.x + size.width / 2;
      const sy = p.y - ip.y + size.height / 2;
      const r = m.size ?? 8;
      return (
        <Group key={m.id}>
          <Circle cx={sx} cy={sy} r={r + 2} color="rgba(0,0,0,0.4)" />
          <Circle cx={sx} cy={sy} r={r + 1} color="white" />
          <Circle cx={sx} cy={sy} r={r} color={m.color ?? RF.red} />
        </Group>
      );
    });
  };

  const resetAll = () => {
    setMarkers(DEMO_MARKERS); setPolygonPoints([]); setPolygons([DEMO_POLYGON]);
    setTapCount(0); setDrawMode(false);
    offsetX.value = 0; offsetY.value = 0; zoomLevel.value = startZoom;
    cameraRef.current = { center: startCenter, zoom: startZoom };
    syncCamera();
  };

  return (
    <SafeAreaView style={s.safe}>
      <StatusBar barStyle="light-content" backgroundColor={RF.bg} />

      {/* Header */}
      <View style={s.header}>
        <Animated.View style={[s.accentBar, { opacity: pulseAnim }]} />
        <View style={s.headerInner}>
          <Text style={s.logo}>RIFTFACTOR</Text>
          <Text style={s.logoSub}>SKIA MAP ENGINE</Text>
        </View>
        <View style={s.liveBadge}>
          <View style={s.liveDot} />
          <Text style={s.liveText}>LIVE</Text>
        </View>
      </View>

      {/* Map */}
      <View style={s.mapWrap}>
        <GestureHandlerRootView style={s.flex1}>
          <GestureDetector gesture={composed}>
            <View style={s.flex1} onLayout={onLayout}>
              <Canvas style={s.flex1}>
                <Group transform={transform}>
                  {renderTiles()}
                  {renderPolygons()}
                  {renderMarkers()}
                </Group>
              </Canvas>
            </View>
          </GestureDetector>
        </GestureHandlerRootView>

        <View style={s.mapInfo}>
          <Text style={s.mapInfoText}>
            z{cameraRef.current.zoom.toFixed(1)} | {tileManager.cacheSize} tiles | {markers.length} markers
          </Text>
        </View>

        {drawMode && (
          <View style={s.drawBanner}>
            <View style={[s.drawDot, { backgroundColor: RF.orange }]} />
            <Text style={s.drawLabel}>DRAW MODE — Tap to add vertices</Text>
          </View>
        )}
      </View>

      {/* Controls */}
      <View style={s.controls}>
        <View style={s.row}>
          <TouchableOpacity style={[s.btn, !drawMode && s.btnRedActive]} onPress={() => setDrawMode(false)}>
            <View style={[s.btnDot, { backgroundColor: RF.red }]} />
            <Text style={[s.btnLabel, !drawMode && s.btnLabelActive]}>MARKERS</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[s.btn, drawMode && s.btnOrangeActive]} onPress={() => setDrawMode(true)}>
            <View style={[s.btnDot, { backgroundColor: RF.orange }]} />
            <Text style={[s.btnLabel, drawMode && s.btnLabelActive]}>POLYGON</Text>
          </TouchableOpacity>
          <TouchableOpacity style={s.btn} onPress={resetAll}>
            <Text style={s.btnLabel}>RESET</Text>
          </TouchableOpacity>
        </View>

        <View style={s.row}>
          {(['dark', 'light', 'voyager'] as const).map(p => (
            <TouchableOpacity key={p} style={[s.tileBtn, tileProvider === p && s.tileBtnActive]} onPress={() => setTileProvider(p)}>
              <Text style={[s.tileBtnText, tileProvider === p && s.tileBtnTextActive]}>{p.toUpperCase()}</Text>
            </TouchableOpacity>
          ))}
        </View>

        <View style={s.statsBar}>
          <Stat value={markers.length} label="Markers" />
          <View style={s.statDiv} />
          <Stat value={tapCount} label="Taps" />
          <View style={s.statDiv} />
          <Stat value={polygonPoints.length} label="Vertices" />
          <View style={s.statDiv} />
          <Stat value={tileManager.cacheSize} label="Cached" />
        </View>
      </View>

      {/* Footer */}
      <View style={s.footer}>
        <Text style={s.footerText}>Built by </Text>
        <Text style={[s.footerText, { color: RF.red, fontWeight: '700' }]}>RiftFactor AI</Text>
        <Text style={s.footerText}> — GPU-accelerated Skia rendering</Text>
      </View>
    </SafeAreaView>
  );
}

function Stat({ value, label }: { value: number; label: string }) {
  return (
    <View style={s.statItem}>
      <Text style={s.statVal}>{value}</Text>
      <Text style={s.statLbl}>{label}</Text>
    </View>
  );
}

// ─── Styles ──────────────────────────────────────────────────────────────────

const s = StyleSheet.create({
  safe: { flex: 1, backgroundColor: RF.bg },
  flex1: { flex: 1 },

  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 12, backgroundColor: RF.bgCard, borderBottomWidth: 1, borderBottomColor: RF.border },
  accentBar: { position: 'absolute', left: 0, top: 0, bottom: 0, width: 3, backgroundColor: RF.red },
  headerInner: { flex: 1, marginLeft: 8 },
  logo: { fontSize: 20, fontWeight: '800', color: RF.text, letterSpacing: 3 },
  logoSub: { fontSize: 10, color: RF.textDim, letterSpacing: 2, marginTop: 1 },
  liveBadge: { flexDirection: 'row', alignItems: 'center', backgroundColor: 'rgba(34,197,94,0.15)', paddingHorizontal: 10, paddingVertical: 4, borderRadius: 12, borderWidth: 1, borderColor: 'rgba(34,197,94,0.3)' },
  liveDot: { width: 6, height: 6, borderRadius: 3, backgroundColor: RF.green, marginRight: 6 },
  liveText: { fontSize: 10, fontWeight: '700', color: RF.green, letterSpacing: 1 },

  mapWrap: { flex: 1, margin: 8, borderRadius: 12, overflow: 'hidden', borderWidth: 1, borderColor: RF.border },
  mapInfo: { position: 'absolute', bottom: 8, left: 8, backgroundColor: RF.bgGlass, paddingHorizontal: 10, paddingVertical: 4, borderRadius: 6, borderWidth: 1, borderColor: RF.border },
  mapInfoText: { fontSize: 10, color: RF.textMuted, fontFamily: 'Courier', letterSpacing: 0.5 },
  drawBanner: { position: 'absolute', top: 8, left: 8, right: 8, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(249,115,22,0.15)', paddingVertical: 6, borderRadius: 6, borderWidth: 1, borderColor: 'rgba(249,115,22,0.3)' },
  drawDot: { width: 8, height: 8, borderRadius: 4, marginRight: 8 },
  drawLabel: { fontSize: 11, fontWeight: '600', color: RF.orange, letterSpacing: 0.5 },

  controls: { paddingHorizontal: 8, paddingBottom: 4 },
  row: { flexDirection: 'row', gap: 8, marginBottom: 8 },
  btn: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', backgroundColor: RF.surface, paddingVertical: 10, borderRadius: 8, borderWidth: 1, borderColor: RF.border },
  btnRedActive: { backgroundColor: 'rgba(239,68,68,0.15)', borderColor: 'rgba(239,68,68,0.4)' },
  btnOrangeActive: { backgroundColor: 'rgba(249,115,22,0.15)', borderColor: 'rgba(249,115,22,0.4)' },
  btnDot: { width: 6, height: 6, borderRadius: 3, marginRight: 8 },
  btnLabel: { fontSize: 11, fontWeight: '700', color: RF.textMuted, letterSpacing: 1.5 },
  btnLabelActive: { color: RF.text },

  tileBtn: { flex: 1, alignItems: 'center', paddingVertical: 6, borderRadius: 6, backgroundColor: RF.surface, borderWidth: 1, borderColor: RF.border },
  tileBtnActive: { borderColor: RF.red, backgroundColor: 'rgba(239,68,68,0.1)' },
  tileBtnText: { fontSize: 10, fontWeight: '600', color: RF.textDim, letterSpacing: 1 },
  tileBtnTextActive: { color: RF.red },

  statsBar: { flexDirection: 'row', backgroundColor: RF.surface, borderRadius: 8, paddingVertical: 8, borderWidth: 1, borderColor: RF.border },
  statItem: { flex: 1, alignItems: 'center' },
  statVal: { fontSize: 16, fontWeight: '700', color: RF.text },
  statLbl: { fontSize: 9, color: RF.textDim, letterSpacing: 1, marginTop: 2 },
  statDiv: { width: 1, backgroundColor: RF.border },

  footer: { flexDirection: 'row', justifyContent: 'center', paddingVertical: 8, borderTopWidth: 1, borderTopColor: RF.border },
  footerText: { fontSize: 10, color: RF.textDim },
});
