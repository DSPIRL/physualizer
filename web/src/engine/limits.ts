export const LIMITS = Object.freeze({
  maxShapes: 4096,
  maxPolylinePoints: 1024,
  maxSimulationPoints: 2048,
  maxSprings: 4096,
  maxParticles: 8192,
  maxExpressionNodes: 4096,
  maxExpressionDepth: 64,
  maxShaders: 16,
  maxShaderSourceBytes: 65_536,
  maxTextLabels: 32,
  feedbackGridColumns: 48,
  feedbackGridRows: 36,
  maxCatchUpSteps: 4,
  fixedStepSec: 1 / 120,
  maxPixelRatio: 1.5,
  minResolutionScale: 0.5,
  maxSimBodies: 32,
  simIterations: 8,
  maxSimForce: 500,
  maxSimSpeed: 50,
  maxSimExtent: 100,
  maxParticleEmitters: 16,
  maxParticleSpawnRate: 4096,
  maxTextLength: 256,
  maxTextLines: 4,
  maxTextTexturePx: 2048,
});

export type Limits = typeof LIMITS;

export const LOW_POWER = Object.freeze({
  fps: 30,
  idleFps: 8,
  idleAfterSec: 3,
  pixelRatio: 1,
  canvasScale: 0.65,
  maxCanvasEdge: 1280,
});
