import { BackSide, Color, ShaderMaterial, Vector2, Vector3 } from 'three';

// Adapted from Abhishek Verma's MIT-licensed R3FSketchMaterial. See the published license.
const pen = /* glsl */ `
float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), u.x),
             mix(hash(i + vec2(0, 1)), hash(i + 1.0), u.x), u.y);
}

float stroke(vec2 p, float angle, float spacing, float seed) {
  float c = cos(angle), s = sin(angle);
  vec2 q = mat2(c, -s, s, c) * p;
  float px = max(length(fwidth(q)) * 0.7071, 0.0001);
  const float bandWidth = 0.44;
  float band = q.x / bandWidth + (noise(vec2(q.y * 6.5, seed)) - 0.5) * 0.74;
  float x = fract(band);
  float y = q.y / spacing + hash(vec2(floor(band), seed)) * 2.0;
  y += (noise(vec2(q.x * 10.0, seed + 3.0)) - 0.5) * 0.59;
  // Two slanting strokes that meet at alternating ends of each pen pass.
  float dist = min(abs(fract((y - x) * 0.5 + 0.5) - 0.5),
                   abs(fract((y + x) * 0.5 + 0.5) - 0.5)) * 2.0 * spacing;
  float pressure = noise(vec2(x * 9.0, y * 0.48 + seed));
  float a = 1.0 - smoothstep(0.24, 1.3, dist / px);
  // Low-pass the subpixel hatch rather than letting strokes flicker in portraits.
  return mix(a * (0.45 + 0.55 * pressure), 0.24, smoothstep(0.18, 0.65, px / spacing));
}

float hatch(vec2 p, float shade, float seed) {
  float space = mix(0.074, 0.045, shade);
  float single = stroke(p, 0.55 + 0.12 * seed, space, seed);
  float cross = stroke(p, -0.50, space * 1.65, seed + 8.0);
  return single * (0.28 + 0.64 * shade) + cross * smoothstep(0.54, 1.0, shade) * 0.39;
}
`;

export function createSketchMaterials() {
  const paper = { value: new Color() };
  const ink = { value: new Color() };
  const edge = { value: new Color() };
  const reveal = { value: 1 };
  const compact = { value: false };
  const surface = new ShaderMaterial({
    uniforms: { paper, ink, reveal, compact, light: { value: new Vector3(-0.57, 0.88, 0.72).normalize() } },
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1,
    vertexShader: /* glsl */ `
      varying vec3 objectPoint, objectNormal, worldNormal;
      void main() {
        objectPoint = position;
        objectNormal = normal;
        worldNormal = mat3(modelMatrix) * normal;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 paper, ink, light;
      uniform float reveal;
      uniform bool compact;
      varying vec3 objectPoint, objectNormal, worldNormal;
      ${pen}
      void main() {
        vec3 n = abs(normalize(objectNormal));
        vec3 weights = pow(n, vec3(6.0));
        weights /= dot(weights, vec3(1.0));
        float shade = 1.0 - max(dot(normalize(worldNormal), light), 0.0);
        vec3 p = objectPoint;
        if (reveal < 1.0 && noise(p.xy * 9.0 + p.z * 4.7) > reveal) discard;
        float marks;
        if (compact) {
          // Blend projections before evaluating the two pen passes on broad surfaces.
          // This keeps the stroke object-local while cutting fragment work in the assistant view.
          vec2 q = weights.x * p.zy + weights.y * p.xz + weights.z * p.xy;
          marks = hatch(q, shade, 3.0);
        } else {
          marks = weights.x * hatch(p.zy, shade, 1.0)
                + weights.y * hatch(p.xz, shade, 3.0)
                + weights.z * hatch(p.xy, shade, 5.0);
        }
        float tooth = noise(vec2(p.x + p.z * 0.77, p.y - p.z * 0.63) * 107.0);
        vec3 color = mix(paper, ink, clamp(0.015 + shade * 0.06 + marks * (0.74 + 0.2 * tooth), 0.0, 1.0));
        gl_FragColor = vec4(color, 1.0);
        #include <colorspace_fragment>
      }
    `,
  });

  // As in SketchOutline, an expanded back-face hull tracks the silhouette in screen pixels.
  const hull = new ShaderMaterial({
    side: BackSide,
    uniforms: { edge, resolution: { value: new Vector2() }, width: { value: 1 } },
    vertexShader: /* glsl */ `
      uniform vec2 resolution;
      uniform float width;
      void main() {
        vec4 clip = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        vec2 direction = normalize((projectionMatrix * vec4(normalMatrix * normal, 0.0)).xy + 1e-6);
        float pressure = 0.76 + 0.24 * sin(dot(position, vec3(13.1, 17.7, 11.3)));
        clip.xy += direction * width * pressure * 2.0 / resolution * clip.w;
        gl_Position = clip;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 edge;
      void main() {
        gl_FragColor = vec4(edge, 1.0);
        #include <colorspace_fragment>
      }
    `,
  });
  return { surface, hull };
}
