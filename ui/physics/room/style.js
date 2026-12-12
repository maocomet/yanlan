import { Color } from 'three';
import { obstacles, room } from './locomotion.js';
import { studyGrain } from './grain.js';

const ink = '#090909';
const paper = '#efebdf';
const palettes = { print: ink, lines: '#111111' };
export const touchPrintPixels = 270_000;

const surfaces = {
  wall: [.68, .84, 1],
  sideWall: [.44, .61, 1],
  ceiling: [.22, .27, 1],
  floor: [.40, 1.06, 1],
  wood: [.30, .76, .45],
  board: [.25, .52, .38],
  back: [.13, .20, .20],
  spines: [[.33, .44, .22], [.58, .34, .16], [.23, .38, .16]],
  page: [.97, .17, 0],
  leaf: [.97, .32, 0],
};
const strokes = { wallEdge: paper, floorEdge: ink, woodEdge: ink, bookEdge: paper, pageEdge: ink, ink };
const roomProjection = 64;
const pageProjection = 71;
const screenCell = 1.16;

function displayColor(hex) {
  return 'vec3(' + [1, 3, 5].map(i => (parseInt(hex.slice(i, i + 2), 16) / 255).toFixed(8)).join(', ') + ')';
}

const grain = `
uniform sampler2D studyGrain;
float thresholdAt(vec2 p) {
  return (texture2D(studyGrain, (floor(p) + 0.5) / 32.0).r * 255.0 + 0.5) / 256.0;
}
`;

const contact = ({ x0, x1, z0, z1 }) => `contactAt(p.xz, vec2(${x0.toFixed(2)}, ${z0.toFixed(2)}),
  vec2(${x1.toFixed(2)}, ${z1.toFixed(2)}))`;

const geometryTone = `
float contactAt(vec2 p, vec2 minimum, vec2 maximum) {
  vec2 distance = max(max(minimum - p, p - maximum), vec2(0.0));
  return 1.0 - smoothstep(0.02, 0.30, length(distance));
}
float shade(vec3 p, vec3 normal) {
  float key = max(0.0, dot(normal, vec3(-0.456, 0.802, 0.385)));
  // The primary fill is broad. Small unlit areas at junctions give the dither room to breathe.
  vec3 offset = p - vec3(-1.65, 1.85, -1.25);
  float reach = 1.0 / (1.0 + 0.085 * dot(offset, offset));
  float xEdge = min(p.x - ${room.walls.left.toFixed(2)}, ${room.walls.right.toFixed(2)} - p.x);
  float zEdge = min(p.z - ${room.walls.back.toFixed(2)}, ${room.walls.front.toFixed(2)} - p.z);
  float verticalJoin = 1.0 - smoothstep(0.0, 0.20, max(xEdge, zEdge));
  float baseJoin = 1.0 - smoothstep(0.0, 0.22, max(p.y, min(xEdge, zEdge)));
  float shadow = ${contact(obstacles[0])};
  shadow += ${contact(obstacles[1])} * 0.62;
  shadow *= (1.0 - smoothstep(0.0, 0.16, p.y)) * max(0.0, normal.y);
  float corners = 0.27 * verticalJoin + 0.23 * baseJoin + 0.38 * shadow;
  float fill = (0.34 + 0.75 * reach) * key + 0.39 * reach - 0.44;
  return STUDY_BASE + STUDY_LIGHT * fill - STUDY_CONTACT * corners;
}
`;

function printSurface(original, parameters, kind, anchor, texture) {
  const material = original.clone();
  const bound = ['spines', 'page', 'leaf'].includes(kind);
  const page = kind === 'page' || kind === 'leaf';
  material.customProgramCacheKey = () => `study-print/${anchor}/${kind}/${parameters.join('/')}`;
  material.onBeforeCompile = program => {
    program.uniforms.studyGrain = { value: texture };
    const world = 'varying vec3 vStudyWorld;';
    const uv = bound ? 'varying vec2 vStudyPaper;' : '';
    program.vertexShader = program.vertexShader
      .replace('#include <common>', `#include <common>\n${world}\n${uv}\n${bound ? 'attribute vec2 studyPaper;' : ''}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vStudyWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;
        ${bound ? 'vStudyPaper = studyPaper;' : ''}
      `);
    program.fragmentShader = program.fragmentShader
      .replace('#include <common>', `#include <common>
        ${world}
        ${uv}
        #define STUDY_BASE ${parameters[0].toFixed(3)}
        #define STUDY_LIGHT ${parameters[1].toFixed(3)}
        #define STUDY_CONTACT ${parameters[2].toFixed(3)}
        ${grain}
        ${geometryTone}
      `)
      .replace('#include <colorspace_fragment>', `#include <colorspace_fragment>
        vec3 normal = normalize(cross(dFdx(vStudyWorld), dFdy(vStudyWorld)));
        ${anchor === 'surface' ? `
          vec3 axis = abs(normal);
          ${bound ? `
            // Paper coordinates are attached to the mesh vertices; the hinge and curl carry their ink.
            vec2 carrier = vStudyPaper.xy * vec2(0.30, 0.39) * ${pageProjection.toFixed(1)};
          ` : `
            vec2 carrier = (axis.y > max(axis.x, axis.z) ? vStudyWorld.xz :
              axis.x > axis.z ? vStudyWorld.zy : vStudyWorld.xy) * ${roomProjection.toFixed(1)};
            carrier = mat2(0.94, 0.342, -0.342, 0.94) * carrier;
          `}
          vec2 span = fwidth(carrier);
          float pixelSpan = max(span.x, span.y);
        ` : ''}
        float tone = smoothstep(0.135, 0.925, shade(vStudyWorld, normal));
        ${page ? `
          vec2 margins = min(vStudyPaper.xy, 1.0 - vStudyPaper.xy);
          float edge = 1.0 - smoothstep(0.0, 0.034, min(margins.x * 0.80, margins.y));
          tone = mix(tone, 1.0, ${kind === 'leaf' ? '0.89' : '0.97'}) - edge * 0.085;
        ` : ''}
        float mark = step(0.5, tone);
        if (tone > 0.002 && tone < 0.998) {
          vec2 screenPoint = gl_FragCoord.xy / ${screenCell.toFixed(2)};
          ${anchor === 'surface' ? `
            float threshold;
            if (pixelSpan < 0.31) threshold = thresholdAt(carrier * 2.0);
            else if (pixelSpan < 0.46) {
              threshold = mix(thresholdAt(carrier * 2.0), thresholdAt(carrier),
                smoothstep(0.31, 0.46, pixelSpan));
            } else if (pixelSpan < 0.72) threshold = thresholdAt(carrier);
            else if (pixelSpan < 1.10) {
              threshold = mix(thresholdAt(carrier), thresholdAt(screenPoint),
                smoothstep(0.72, 1.10, pixelSpan));
            } else threshold = thresholdAt(screenPoint);
          ` : 'float threshold = thresholdAt(screenPoint);'}
          mark = step(threshold, tone);
        }
        gl_FragColor.rgb = mix(${displayColor(ink)}, ${displayColor(paper)}, mark);
      `);
  };
  return material;
}

// Leave the original materials available for an exact comparison at the same camera pose.
export function createStudyStyle(materials, anchor = 'surface') {
  const toPrint = new Map(), toLines = new Map();
  const texture = studyGrain();
  const register = (original, replacement) => {
    toPrint.set(original, replacement);
    toLines.set(replacement, original);
  };
  for (const [kind, parameters] of Object.entries(surfaces)) {
    if (kind === 'spines') {
      materials.spines.forEach((material, index) => register(material, printSurface(material, parameters[index], kind, anchor, texture)));
    } else {
      const material = materials[kind];
      register(material, printSurface(material, parameters, kind, anchor, texture));
    }
  }
  for (const [kind, color] of Object.entries(strokes)) {
    const replacement = materials[kind].clone();
    replacement.color = new Color(color);
    register(materials[kind], replacement);
  }
  return {
    apply(group, style) {
      const mapping = style === 'print' ? toPrint : toLines;
      group?.traverse(object => {
        const material = mapping.get(object.material);
        if (material) object.material = material;
      });
    },
    background(style) { return palettes[style]; },
    dispose() {
      texture.dispose();
      toPrint.forEach(material => material.dispose());
    },
  };
}
