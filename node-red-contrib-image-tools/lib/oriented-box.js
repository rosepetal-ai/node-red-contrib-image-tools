/**
 * Geometry of oriented bounding boxes (OBB) for cropping.
 * Pure JavaScript — no dependency on Node-RED runtime.
 *
 * A box arrives as four corners normalized 0-1 (`raw_boxes`). Normalized
 * coordinates are not isotropic unless the image is square, so everything
 * here is done in pixels: a box that is a rectangle in the image is only a
 * rectangle once its corners are multiplied by the width and the height.
 */
'use strict';

const RAD_TO_DEG = 180 / Math.PI;
const DEG_TO_RAD = Math.PI / 180;

/** How the upright crop of a rotated box is oriented. */
const ORIENTATIONS = ['nearest', 'landscape', 'corners'];

/**
 * Below this displacement (pixels, at the far end of the box) a box counts as
 * axis-aligned and is cut straight out of the image, without resampling.
 */
const AXIS_ALIGNED_TOLERANCE_PX = 0.5;

/**
 * Read four corners given as `[[x, y], …]` (the inferencer nodes) or
 * `[{x, y}, …]` (the raw Triton JSON).
 * @returns {number[][]|null} four `[x, y]` pairs, or null if the shape is wrong
 */
function readCorners(rawBoxes) {
  if (!Array.isArray(rawBoxes) || rawBoxes.length !== 4) return null;
  const out = [];
  for (const p of rawBoxes) {
    let x, y;
    if (Array.isArray(p) && p.length >= 2) {
      [x, y] = p;
    } else if (p && typeof p === 'object') {
      ({ x, y } = p);
    } else {
      return null;
    }
    if (typeof x !== 'number' || typeof y !== 'number' ||
        !Number.isFinite(x) || !Number.isFinite(y)) {
      return null;
    }
    out.push([x, y]);
  }
  return out;
}

/** Normalize an angle in degrees to [-180, 180). */
function wrap180(deg) {
  return ((((deg + 180) % 360) + 360) % 360) - 180;
}

/**
 * Fit the rectangle described by four normalized corners, in pixels, and pick
 * the orientation of its upright crop.
 *
 * The corner order of an OBB carries no dependable "up": YOLO lists the
 * corners starting from an arbitrary one and its angle is only defined modulo
 * 180°. So the orientation is a choice:
 *
 *  - `nearest`   the box is straightened by the smallest rotation, at most
 *                45°; the crop shows the object as it looks in the image.
 *  - `landscape` the long side ends up horizontal, turning at most 90°.
 *  - `corners`   the edge from corner 0 to corner 1 ends up horizontal,
 *                pointing right, whatever rotation that takes.
 *
 * @param {number[][]} corners four `[x, y]` pairs, normalized 0-1
 * @param {number} imageWidth
 * @param {number} imageHeight
 * @param {string} [orientation='nearest']
 * @returns {{cx:number, cy:number, width:number, height:number, angle:number,
 *            axisAligned:boolean}} centre and size in pixels; `angle` is the
 *   direction of the crop's x axis in the image, in degrees, clockwise on
 *   screen (y down), i.e. the rotation the crop removes
 */
function fitOrientedRect(corners, imageWidth, imageHeight, orientation = 'nearest') {
  const p = corners.map(([x, y]) => [x * imageWidth, y * imageHeight]);

  const cx = (p[0][0] + p[1][0] + p[2][0] + p[3][0]) / 4;
  const cy = (p[0][1] + p[1][1] + p[2][1] + p[3][1]) / 4;

  // Opposite edges are averaged, so a quad that is not quite a rectangle
  // still yields the rectangle closest to it.
  const ux = ((p[1][0] - p[0][0]) + (p[2][0] - p[3][0])) / 2;
  const uy = ((p[1][1] - p[0][1]) + (p[2][1] - p[3][1])) / 2;
  const vx = ((p[3][0] - p[0][0]) + (p[2][0] - p[1][0])) / 2;
  const vy = ((p[3][1] - p[0][1]) + (p[2][1] - p[1][1])) / 2;

  let width = Math.hypot(ux, uy);
  let height = Math.hypot(vx, vy);
  let angle = Math.atan2(uy, ux) * RAD_TO_DEG;

  // The same rectangle can be said with its x axis a quarter turn further and
  // width and height swapped; the modes only choose among those four readings.
  const quarterTurns = (k) => {
    angle -= k * 90;
    if (k % 2 !== 0) [width, height] = [height, width];
  };

  const isSquare = Math.abs(width - height) < AXIS_ALIGNED_TOLERANCE_PX;

  if (orientation === 'corners') {
    angle = wrap180(angle);
  } else if (orientation === 'landscape' && !isSquare) {
    if (height > width) quarterTurns(1);
    angle = wrap180(angle);
    if (angle > 90) angle -= 180;
    else if (angle <= -90) angle += 180;
  } else {
    quarterTurns(Math.round(angle / 90));
  }

  const drift = Math.abs(Math.sin(angle * DEG_TO_RAD)) * Math.max(width, height);
  const axisAligned = Math.abs(angle) < 90 && drift < AXIS_ALIGNED_TOLERANCE_PX;

  return { cx, cy, width, height, angle: axisAligned ? 0 : angle, axisAligned };
}

/**
 * The corners of an oriented rectangle in the image, in pixels, in the order
 * they have in its upright crop: top-left, top-right, bottom-right, bottom-left.
 */
function orientedRectCorners({ cx, cy, width, height, angle }) {
  const rad = angle * DEG_TO_RAD;
  const cos = Math.cos(rad), sin = Math.sin(rad);
  const hw = width / 2, hh = height / 2;
  const at = (x, y) => [cx + x * cos - y * sin, cy + x * sin + y * cos];
  return [at(-hw, -hh), at(hw, -hh), at(hw, hh), at(-hw, hh)];
}

module.exports = {
  ORIENTATIONS,
  AXIS_ALIGNED_TOLERANCE_PX,
  readCorners,
  fitOrientedRect,
  orientedRectCorners
};
