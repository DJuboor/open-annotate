/** A point cloud to turn and zoom, colored by height, or with its own colors. */
import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { messageOf, Notice } from "@/ui";

interface Header {
  count: number;
  min: [number, number, number];
  max: [number, number, number];
  intensity: boolean;
  color: boolean;
}

/** Reads the format that media/__init__.py of the server describes. */
function read(data: ArrayBuffer): {
  header: Header;
  positions: Float32Array;
  colors: Float32Array;
} {
  const start = new DataView(data);
  if (start.getUint32(0, false) !== 0x4f415043) throw new Error("This is not a point cloud");
  const length = start.getUint32(4, true);
  const header: Header = JSON.parse(new TextDecoder().decode(new Uint8Array(data, 8, length)));
  const n = header.count;
  const positions = new Float32Array(data, 8 + length, n * 3);
  const colors = new Float32Array(n * 3);
  const after = 8 + length + n * 12 + (header.intensity ? n : 0);
  if (header.color) {
    const given = new Uint8Array(data, after, n * 3);
    for (let i = 0; i < n * 3; i++) colors[i] = (given[i]! / 255) ** 2.2;
  } else {
    const heights = Float32Array.from({ length: 1000 }, (_, i) => {
      return positions[Math.floor((i / 1000) * n) * 3 + 2]!;
    }).sort();
    const low = heights[20]!;
    const span = heights[980]! - low || 1;
    const color = new THREE.Color();
    for (let i = 0; i < n; i++) {
      const h = Math.min(Math.max((positions[i * 3 + 2]! - low) / span, 0), 1);
      color.setHSL(0.62 - h * 0.5, 0.7, 0.4 + h * 0.2).toArray(colors, i * 3);
    }
  }
  return { header, positions, colors };
}

/** The only scan of a file, or the first of a drive. */
function firstScan(data: ArrayBuffer): ArrayBuffer {
  const start = new DataView(data);
  if (start.getUint32(0, false) !== 0x4f414452) return data;
  const begin = 8 + start.getUint32(4, true);
  const { scans } = JSON.parse(new TextDecoder().decode(new Uint8Array(data, 8, begin - 8)));
  return data.slice(begin + scans[0].at, begin + scans[0].at + scans[0].bytes);
}

export default function Cloud({ url }: { url: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    const element = box.current!;
    const stop = new AbortController();
    const cleaning: (() => void)[] = [];
    const show = async () => {
      const answer = await fetch(url, { signal: stop.signal });
      if (!answer.ok) throw new Error("This point cloud could not be loaded.");
      const { header, positions, colors } = read(firstScan(await answer.arrayBuffer()));
      const renderer = new THREE.WebGLRenderer({ antialias: true });
      renderer.setPixelRatio(devicePixelRatio);
      renderer.setSize(element.clientWidth, element.clientHeight);
      element.append(renderer.domElement);
      const points = new THREE.BufferGeometry();
      points.setAttribute("position", new THREE.BufferAttribute(positions, 3));
      points.setAttribute("color", new THREE.BufferAttribute(colors, 3));
      const look = new THREE.PointsMaterial({
        size: 1.5 * devicePixelRatio,
        sizeAttenuation: false,
        vertexColors: true,
      });
      const scene = new THREE.Scene();
      scene.background = new THREE.Color(0x111214);
      scene.add(new THREE.Points(points, look));
      const middle = header.min.map((low, i) => (low + header.max[i]!) / 2);
      const size = Math.max(...header.min.map((low, i) => header.max[i]! - low), 0.001);
      const camera = new THREE.PerspectiveCamera(
        50,
        element.clientWidth / element.clientHeight,
        size / 1000,
        size * 10,
      );
      camera.up.set(0, 0, 1);
      camera.position.set(middle[0]! - size * 0.35, middle[1]!, middle[2]! + size * 0.3);
      const controls = new OrbitControls(camera, renderer.domElement);
      controls.target.set(middle[0]!, middle[1]!, middle[2]!);
      const draw = () => renderer.render(scene, camera);
      controls.addEventListener("change", draw);
      controls.update();
      draw();
      const fit = new ResizeObserver(() => {
        renderer.setSize(element.clientWidth, element.clientHeight);
        camera.aspect = element.clientWidth / element.clientHeight;
        camera.updateProjectionMatrix();
        draw();
      });
      fit.observe(element);
      cleaning.push(() => {
        fit.disconnect();
        controls.dispose();
        points.dispose();
        look.dispose();
        renderer.dispose();
        renderer.domElement.remove();
      });
      if (stop.signal.aborted) for (const clean of cleaning) clean();
    };
    show().catch((problem) => !stop.signal.aborted && setError(problem));
    return () => {
      stop.abort();
      for (const clean of cleaning) clean();
    };
  }, [url]);
  if (error) {
    return (
      <Notice tone="bad" className="m-6">
        {messageOf(error)}
      </Notice>
    );
  }
  return (
    <div
      ref={box}
      role="img"
      aria-label="Point cloud. Drag to turn it, scroll to zoom"
      data-stage="turns"
      className="absolute inset-0 overflow-hidden bg-[#111214]"
    />
  );
}
